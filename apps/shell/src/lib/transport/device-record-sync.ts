/**
 * The device record, kept in step with the seal gate's mirror of it: read at
 * unlock, at every read of the documents and before every batch, and written
 * before the request it records. Forget this device deletes it and tells this
 * browser's other tabs, which lock. See `device-record.ts` for what it holds.
 */

import { adForLocalPrefs, decryptEnvelope, encryptEnvelope } from "@/lib/crypto";
import {
  type DeviceBackend,
  decodeRecord,
  defaultDeviceBackend,
  deviceRecordName,
  EMPTY_RECORD,
  encodeRecord,
  RECORD_QUIET_MS,
  RecordHungError,
  recordEpoch,
  withRecordLock,
} from "./device-record";
import { TransportLockedError } from "./errors";
import type { SealGate } from "./seal-gate";

/** The channel Forget this device tells this browser's other tabs on. */
const FORGET_CHANNEL = "superstow-device-record";

/**
 * What Forget tells the other tabs: which record went, and the copy of it this tab
 * knew. Nothing is stored. The name is keyed by the account's content key, so only
 * a tab of the same account matches it, and a page without the key cannot make one.
 */
type ForgottenMessage = { readonly forgotten: string; readonly epoch: string | null };

const isForgottenMessage = (data: unknown): data is ForgottenMessage =>
  typeof data === "object" &&
  data !== null &&
  typeof (data as ForgottenMessage).forgotten === "string" &&
  ((data as ForgottenMessage).epoch === null ||
    typeof (data as ForgottenMessage).epoch === "string");

/** Null where the browser has none: the other tabs then lock at their next read. */
function openForgetChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    const channel = new BroadcastChannel(FORGET_CHANNEL);
    // Node's keeps a test process alive; a browser's has no such method.
    (channel as { unref?: () => void }).unref?.();
    return channel;
  } catch {
    return null;
  }
}

interface RecordSyncDeps {
  readonly gate: SealGate;
  /** The content key; throws when locked. Never stored here. */
  readonly getKey: () => Uint8Array;
  readonly getAccountId: () => string | null;
  /** Where the record is kept. Null: nowhere. Absent: IndexedDB, or null where the
   *  browser has none. */
  readonly deviceBackend?: DeviceBackend | null;
  /** This account's record was forgotten, here or in another tab: lock. */
  readonly onRecordGone: () => void;
  /** See `SealedVaultDeps.onForgottenElsewhere`. */
  readonly onForgottenElsewhere: () => boolean;
}

export function createRecordSync({
  gate,
  getKey,
  getAccountId,
  deviceBackend,
  onRecordGone,
  onForgottenElsewhere,
}: RecordSyncDeps) {
  let backend = deviceBackend;
  // One at a time in this page, and each after the changes made before it asked.
  let recordTail: Promise<void> = Promise.resolve();
  const lastStored = new Map<string, string>();
  // The record this page has read or written, by name. If that one is no longer there
  // it was forgotten on purpose, and this page's mirror must not go back into it or
  // into a new one. Survives a lock. Not until a read or write has landed: a device
  // whose store is failing has forgotten nothing.
  const known = new Map<string, string>();
  let forgotten = 0;
  // A store that hung, by account: not asked again before this, in this page. Per
  // account, or the next one to unlock would read nothing and be refused nothing.
  const quietUntil = new Map<string, number>();

  /** Nothing of this account's is kept here. */
  function forgetCopy(account: string, name: string): void {
    forgotten++;
    gate.forget(account);
    known.delete(name);
    lastStored.delete(name);
    quietUntil.delete(account);
  }

  /** Nothing of this account's is kept here, and what is open now locks. */
  function recordGone(account: string, name: string): void {
    forgetCopy(account, name);
    onRecordGone();
  }

  // The record another tab forgot and told this one of, or a read found gone, while
  // this page saves what is open before it locks. The lock then forgets this page's copy.
  let forgottenElsewhere: { readonly account: string; readonly name: string } | null = null;
  const forgetChannel = openForgetChannel();
  if (forgetChannel) forgetChannel.onmessage = (e) => void heardForgotten(e.data);

  async function heardForgotten(data: unknown): Promise<void> {
    if (!isForgottenMessage(data) || forgottenElsewhere) return;
    const account = getAccountId();
    if (!account) return;
    let name: string;
    try {
      name = await deviceRecordName(getKey(), account);
    } catch {
      return;
    }
    if (name !== data.forgotten || getAccountId() !== account) return;
    // On a newer record than the one forgotten: this page unlocked after it.
    const had = known.get(name);
    if (had !== undefined && data.epoch !== null && had !== data.epoch) return;
    goneSaveFirst(account, name);
  }

  /** The record has gone: what is open saves, as the rail's Lock does, then the lock
   *  forgets this page's copy. Whether another tab's Forget said so or a read found
   *  it, by Forget or the browser clearing site data: nothing tells those apart, and
   *  a marker would be something left behind. */
  function goneSaveFirst(account: string, name: string): void {
    if (forgottenElsewhere) return;
    forgottenElsewhere = { account, name };
    if (onForgottenElsewhere()) return;
    // Nothing open to save first. In the middle of an unlock there is nothing to
    // lock either: the unlock goes on as a new device's, with no copy.
    forgottenElsewhere = null;
    recordGone(account, name);
  }

  /**
   * Read the record, merge it with the mirror, and write it if that changed it.
   * Never rejects, and nothing is lost if it fails: the mirror keeps it, the next
   * one tries again, and until one lands the gate refuses shared writes. A record
   * that will not open is left as it is.
   */
  function syncRecord(): Promise<void> {
    const account = getAccountId();
    if (!account) return Promise.resolve();
    const owner = gate.owner();
    if (Date.now() < (quietUntil.get(account) ?? 0)) {
      // Not asked, so a change waiting to be written has not landed.
      if (owner.isDirty()) owner.recordFailed(true);
      return Promise.resolve();
    }
    const forgottenAt = forgotten;
    const run = recordTail.then(async () => {
      // This mirror was forgotten while this waited its turn: it goes nowhere.
      if (forgotten !== forgottenAt) return;
      if (backend === undefined) backend = defaultDeviceBackend();
      const store = backend;
      if (!store) {
        owner.recordFailed(true);
        return;
      }
      // Not this account's page any more, or its copy was forgotten meanwhile: a lock
      // after another tab's Forget runs outside this queue.
      const isHers = () => getAccountId() === account && forgotten === forgottenAt;
      let taken = false;
      // Set while only the stamp's write is out: a hang then is the stamp's, not the read's.
      type Stamp = { readonly name: string; readonly stored: string; readonly epoch: string };
      let stamping = null as Stamp | null;
      try {
        if (!isHers()) return;
        const name = await deviceRecordName(getKey(), account);
        // Another tab forgot it, and this page locks once what is open is saved.
        const dropped = () => !isHers() || forgottenElsewhere?.name === name;
        if (dropped()) return;
        let gone = false;
        await withRecordLock(name, async () => {
          const stored = await store.get(name);
          if (dropped()) return;
          if (!owner.isDirty() && stored !== undefined && stored === lastStored.get(name)) {
            owner.recordFailed(false);
            return;
          }
          const ad = adForLocalPrefs(`device-record\0${account}`);
          const text =
            stored === undefined
              ? null
              : new TextDecoder().decode(decryptEnvelope(stored, getKey(), ad));
          // A record with none has been written by a tab on an earlier build, which
          // says nothing about whether it is the same one.
          const said = text === null ? null : recordEpoch(text);
          const had = known.get(name);
          gone = had !== undefined && (said === null || (said !== "" && said !== had));
          if (gone) return;
          const epoch = said || had || crypto.randomUUID();
          const theirs = text === null ? EMPTY_RECORD : decodeRecord(text);
          owner.taken();
          taken = true;
          owner.absorb(theirs);
          const next = encodeRecord(owner.record(), epoch);
          const unchanged = stored !== undefined && encodeRecord(theirs, epoch) === next;
          // One with none is written even unchanged, so the first tab to get here stamps
          // the epoch every other tab then reads, rather than each keeping its own.
          if (unchanged && said !== "") {
            lastStored.set(name, stored);
          } else {
            const sealed = encryptEnvelope(new TextEncoder().encode(next), getKey(), ad);
            if (unchanged && stored !== undefined) stamping = { name, stored, epoch };
            try {
              await store.set(name, sealed);
              lastStored.set(name, sealed);
            } catch (err) {
              // Only the stamp failed, and nothing is lost: go on as if it was not tried.
              if (!unchanged || stored === undefined) throw err;
              lastStored.set(name, stored);
            }
          }
          known.set(name, epoch);
          owner.recordFailed(false);
        });
        if (gone) goneSaveFirst(account, name);
      } catch (err) {
        if (err instanceof RecordHungError) {
          quietUntil.set(account, Date.now() + RECORD_QUIET_MS);
        }
        // Only the stamp hung: the read answered and nothing is lost, as when it fails.
        if (stamping && err instanceof RecordHungError && isHers()) {
          lastStored.set(stamping.name, stamping.stored);
          known.set(stamping.name, stamping.epoch);
          owner.recordFailed(false);
          return;
        }
        if (taken) owner.unsaved();
        // A lock: the key has gone, and the next unlock writes what is waiting.
        if (!(err instanceof TransportLockedError)) owner.recordFailed(true);
      }
    });
    recordTail = run;
    return run;
  }

  /** In the quiet after a hung write the record is still waiting, not known broken. */
  const recordWaiting = () => Date.now() < (quietUntil.get(getAccountId() ?? "") ?? 0);

  /** Only if there is something to write. */
  const flushRecord = () => (gate.owner().isDirty() ? syncRecord() : Promise.resolve());

  /** Whether the stored record has the note as private, with what this page knows.
   *  Only looked at: nothing is taken into the gate, written, or judged by it. */
  async function privateInRecord(noteId: string): Promise<boolean> {
    const account = getAccountId();
    if (!account) return false;
    if (backend === undefined) backend = defaultDeviceBackend();
    const store = backend;
    if (!store) return false;
    try {
      const key = getKey();
      const name = await deviceRecordName(key, account);
      const stored = await withRecordLock(name, () => store.get(name));
      // Locked, or another account's page, meanwhile.
      if (stored === undefined || getAccountId() !== account || getKey() !== key) return false;
      const ad = adForLocalPrefs(`device-record\0${account}`);
      const text = new TextDecoder().decode(decryptEnvelope(stored, key, ad));
      return gate.isPrivateWith(noteId, decodeRecord(text));
    } catch {
      return false;
    }
  }

  return {
    privateInRecord,

    /** At unlock, before anything is sent: read the device record into the gate. */
    async openRecord(): Promise<void> {
      const before = forgotten;
      await syncRecord();
      // Forgotten while this page was locked: there may be a new record to read.
      if (forgotten !== before) await syncRecord();
      gate.seedFromRecord();
    },

    syncRecord,

    flushRecord,

    recordWaiting,

    /** Delete this account's record, whatever state it is in, and everything this
     *  page holds of it. This locks: what the record held guarded what is open now.
     *  The other tabs are told at once, and lock; one that misses it finds the record
     *  gone at its next read, and does the same. */
    async forgetRecord(): Promise<void> {
      const account = getAccountId();
      if (!account) throw new TransportLockedError();
      if (backend === undefined) backend = defaultDeviceBackend();
      const store = backend;
      const name = await deviceRecordName(getKey(), account);
      const epoch = known.get(name) ?? null;
      const run = recordTail.then(async () => {
        if (store) await withRecordLock(name, () => store.delete(name));
      });
      recordTail = run.catch(() => undefined);
      await run;
      forgetChannel?.postMessage({ forgotten: name, epoch } satisfies ForgottenMessage);
      recordGone(account, name);
    },

    /** On lock: a record forgotten elsewhere is forgotten here now. */
    clear(): void {
      if (forgottenElsewhere) {
        const { account, name } = forgottenElsewhere;
        forgottenElsewhere = null;
        forgetCopy(account, name);
      }
      lastStored.clear();
    },
  };
}
