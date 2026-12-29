/**
 * `HttpTransport` — the web implementation of the plaintext transport seam.
 *
 * It COMPOSES the ciphertext `api` client (the HTTP + session layer) and adds
 * the crypto layer ABOVE it: it holds the content key in a closure-private
 * variable, seals plaintext under the correct associated data before sending,
 * and decrypts ciphertext responses back to plaintext. The frontend above it
 * never touches key material or ciphertext, and the server only ever stores
 * what this module sealed.
 *
 * Crypto is reused VERBATIM from `lib/crypto` — the `adFor*` builders and
 * `encrypt/decryptEnvelope` are imported, never re-implemented, so the AD
 * byte-layout keeps mirroring the Rust `ad_for_*` exactly.
 *
 * Note metadata (path, frontmatter, structure), the declared folders and the
 * access rules are sealed too, through `sealed-vault.ts`; folder moves and
 * search run in the browser, because the server cannot read what they need.
 *
 * This file keeps the key and the session's state, and composes the gateways:
 * `notes.ts`, `proposals.ts`, `bridges.ts`, `folders.ts` and `account.ts`,
 * with the body cache in `note-bodies.ts`, a note's history in
 * `note-history.ts`, and the note writes they share in `note-writes.ts`.
 *
 * Agents reach a web vault through a bridge the person runs and approves
 * here: the shared key is sealed to the bridge in this tab, never by the
 * server.
 */

import { createSignal } from "solid-js";
import type { createApiClient } from "@/lib/api/client";
import { forgetTabLock, keepTabLock, tabLockFor } from "@/lib/auth/tab-lock";
import { resumeDecision } from "@/lib/idle-lock";
import { createAccountActions } from "./account";
import { createBridgesGateway } from "./bridges";
import { createSessionState, type KeySession, resetSessionState } from "./context";
import type { DeviceBackend } from "./device-record";
import { createDraftsGateway } from "./drafts";
import type { DraftBackend } from "./drafts-store";
import { TransportLockedError } from "./errors";
import { createFoldersGateway } from "./folders";
import { defaultKeptKeyStore, type KeptKeyStore, openKept, sealKept, sweepKept } from "./kept-key";
import { createLocalSealer, prefsSlotFor } from "./local-sealer";
import { createNoteBodies } from "./note-bodies";
import { createNoteDraftsGateway } from "./note-drafts";
import { createNoteHistory } from "./note-history";
import { createNoteWrites } from "./note-writes";
import { createNotesGateway } from "./notes";
import { createProposalsGateway } from "./proposals";
import { createSealedVault } from "./sealed-vault";
import type { Transport, UnlockSecret } from "./types";
import { openContentKey } from "./web-key";

type ApiClient = ReturnType<typeof createApiClient>;

interface HttpTransportConfig {
  readonly api: ApiClient;
  /** Draft storage substrate; defaults to the auto-selected module backend. */
  readonly draftBackend?: DraftBackend;
  /** Where the device record is kept. Null: nowhere, and shared writes are refused.
   *  Absent: IndexedDB, or null where the browser has none. */
  readonly deviceBackend?: DeviceBackend | null;
  /** Vault changes heard on the event stream (`Realtime.vaultChangesHeard`), so a
   *  plain read can reuse the documents until one is. Absent: it never does. */
  readonly vaultChanges?: () => number | null;
  /** Where the unlocked key is kept between page loads. Null: nowhere, and
   *  every reload asks for the passphrase. Absent: IndexedDB where there is one. */
  readonly keptKeys?: KeptKeyStore | null;
  /** The lock time (null: never). Given, the key kept on this device is wiped
   *  as the transport is made if that time has passed since its last activity. */
  readonly lockTimeMs?: () => number | null;
  readonly now?: () => number;
}

/** How often activity moves the kept key's last-activity time on. The stored
 *  time is at most this far behind, which only makes a reload lock sooner. */
const TOUCH_EVERY_MS = 10_000;
/** How long a page load waits for the kept key before showing the lock screen. */
const RESUME_READ_DEADLINE_MS = 3000;
/** How long an unlock waits for the kept key to be written before going on. */
const KEEP_WRITE_DEADLINE_MS = 1000;

export function createHttpTransport({
  api,
  draftBackend,
  deviceBackend,
  vaultChanges,
  keptKeys,
  lockTimeMs,
  now = Date.now,
}: HttpTransportConfig): Transport {
  // The unlocked content key. Private to this closure — never exported, never
  // handed to a caller, and the only copy in the app. Zeroed on lock/replace.
  let key: Uint8Array | null = null;
  // Whose key it is. The wrap's AD is bound to the account, so re-wrapping on
  // a passphrase change needs the id the key was opened for.
  let keyAccountId: string | null = null;
  // Where this account's preferences sit in this browser's storage: derived
  // from the key, so storage does not name the account. Null while locked.
  let prefsSlot: string | null = null;
  // What locks this tab, the way Lock vault does, when another tab forgets the device.
  const forgottenListeners = new Set<() => void>();
  // What reads the access rules again once this tab has written them.
  const rulesListeners = new Set<() => void>();
  const keyMovedListeners = new Set<(version: number) => void>();
  // Reactive "is unlocked" flag, kept in lock-step with `key` so guards reading
  // `isUnlocked()` react to this transport's own custody state.
  const [unlocked, setUnlocked] = createSignal(false);

  // The key kept on this device between page loads (see kept-key.ts). Every
  // write, touch and wipe from this page runs in order on `keptOps`, so a lock
  // always lands after the keep it follows, and a resume reads after both.
  const kept = keptKeys === undefined ? defaultKeptKeyStore() : keptKeys;
  let keptOps: Promise<void> = Promise.resolve();
  const onKept = (op: (store: KeptKeyStore) => Promise<void>) => {
    if (!kept) return;
    keptOps = keptOps.then(() => op(kept)).catch(() => undefined);
  };
  // A key whose lock time has passed goes as soon as a page is made, before
  // anything else reads it.
  if (lockTimeMs) onKept((store) => sweepKept(store, lockTimeMs(), now()));
  // Moved on by every lock, so a resume a lock overtook does not open.
  let locks = 0;
  // Set by a lock here, cleared by an unlock here or one heard from another
  // tab. An idle lock leaves the key kept while another tab is in use, for a
  // reload; this page, which locked, stays locked until the person unlocks.
  // Why and where it locked are kept for the tab (see `tab-lock`), so a page
  // loaded again in it while locked says why and goes back there.
  let lockedHere = false;
  // The account the last resume asked about: whose lock a page loaded while
  // locked may show.
  let resumingFor: string | null = null;
  // Whether this page kept the key, or opened the one kept: if it has gone
  // since, another tab locked the vault, or its lock time passed everywhere.
  let keptHere = false;
  /** Wipe the kept key. This page did, so it is no sign of a lock elsewhere. */
  const dropKept = () => {
    keptHere = false;
    onKept((store) => store.clear());
  };
  // The last activity this page knows of: its own, or for a page that resumed,
  // the one stored with the kept key. A page load is not activity.
  let lastTouch = 0;

  function requireKey(): Uint8Array {
    if (!key) throw new TransportLockedError();
    return key;
  }

  const vault = createSealedVault({
    api,
    getKey: requireKey,
    ...(vaultChanges ? { vaultChanges } : {}),
    getAccountId: () => keyAccountId,
    deviceBackend,
    onRecordGone: () => {
      if (unlocked()) lockNow();
    },
    onRulesWritten: () => {
      for (const listener of [...rulesListeners]) listener();
    },
    onKeyMoved: (version) => {
      for (const listener of [...keyMovedListeners]) listener(version);
    },
    // Nothing on screen to save first: the vault forgets its copy now, and locks
    // unless this is still unlocking.
    onForgottenElsewhere: () => {
      if (!unlocked() || forgottenListeners.size === 0) return false;
      for (const listener of [...forgottenListeners]) listener();
      return true;
    },
  });

  const state = createSessionState();
  const session: KeySession = { getKey: () => key, requireKey, getAccountId: () => keyAccountId };

  const noteBodies = createNoteBodies({ api, vault, session, state });
  const writes = createNoteWrites({ api, vault, state, bodies: noteBodies, notes: () => notes });
  const history = createNoteHistory({ api, vault, session, bodies: noteBodies });
  // Drafts are client-local, not HTTP: sealed under their own ADs and kept in
  // IndexedDB. The key thunk never leaves `lib/transport`.
  const drafts = createDraftsGateway({ getKey: () => key, backend: draftBackend });
  const noteDrafts = createNoteDraftsGateway({
    getKey: () => key,
    headKey: (snapshotId) => state.headKeys.get(snapshotId),
    sawHead: noteBodies.sawHead,
    privateInRecord: vault.privateInRecord,
    backend: draftBackend,
  });

  const notes = createNotesGateway({
    vault,
    session,
    state,
    bodies: noteBodies,
    writes,
    history,
    forgetDrafts: noteDrafts.forget,
  });
  const proposals = createProposalsGateway({
    api,
    vault,
    session,
    state,
    bodies: noteBodies,
    writes,
  });

  /** Forget the key and everything opened with it, and the key kept on this
   *  device too, unless this is an idle lock and another tab is still in use. */
  function lockNow(opts: Parameters<Transport["lock"]>[0] = {}): void {
    locks++;
    lockedHere = true;
    keepTabLock({ accountId: keyAccountId, reason: opts.reason ?? null, page: opts.page ?? null });
    keptHere = false;
    const accountId = keyAccountId;
    if (opts.ifIdleFor !== undefined && accountId) {
      const period = opts.ifIdleFor;
      onKept((store) => store.clearIfIdle(accountId, period, now()));
    } else {
      onKept((store) => store.clear());
    }
    if (key) key.fill(0);
    key = null;
    vault.clear();
    resetSessionState(state);
    keyAccountId = null;
    prefsSlot = null;
    setUnlocked(false);
  }

  /** Set up the key just opened: what is cached from another goes, and the
   *  preferences slot is worked out. False when a lock or another key came in
   *  meanwhile, and this one was not kept. */
  async function takeKey(opened: Uint8Array, accountId: string): Promise<boolean> {
    if (key && key !== opened) key.fill(0);
    key = opened;
    keyAccountId = accountId;
    prefsSlot = null;
    vault.clear();
    resetSessionState(state);
    const slot = await prefsSlotFor(opened, accountId);
    if (key !== opened) return false;
    prefsSlot = slot;
    return true;
  }

  /** Undo `takeKey` for a key that did not open, unless another has taken its place. */
  function dropKey(opened: Uint8Array): void {
    if (key !== opened) return;
    opened.fill(0);
    key = null;
    keyAccountId = null;
    prefsSlot = null;
  }

  const bridges = createBridgesGateway({ api, vault, state });
  const folders = createFoldersGateway({
    vault,
    writes,
    forgetDrafts: noteDrafts.forget,
    rulesListeners,
  });
  const accountActions = createAccountActions({
    api,
    vault,
    session,
    lockNow,
    forgetKept: dropKept,
  });

  /** Keep the key just opened, for a reload within the lock time. Sealed
   *  first, then written in turn, unless a lock came in between. Storage that
   *  does not answer must not hold up an unlock, so the write is waited on for
   *  a short while only; the chain still puts any later wipe after it. */
  async function keepKey(opened: Uint8Array, accountId: string): Promise<void> {
    if (!kept) return;
    const record = await sealKept(opened, accountId, now()).catch(() => null);
    if (!record) return;
    onKept(async (store) => {
      if (key !== opened) return;
      await store.write(record);
      keptHere = true;
    });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      keptOps,
      new Promise<void>((resolve) => {
        deadline = setTimeout(resolve, KEEP_WRITE_DEADLINE_MS);
      }),
    ]);
    clearTimeout(deadline);
  }

  return {
    notes,
    proposals,
    drafts,
    noteDrafts,
    localPrefs: createLocalSealer(
      () => key,
      () => prefsSlot,
    ),
    bridges,
    billing: {
      summary: () => api.billing.summary(),
      checkout: async (months: number) => (await api.billing.checkout(months)).url,
    },
    folders,
    push: api.push,
    sessions: api.sessions,
    account: api.account,
    server: api.server,
    auth: api.auth,

    async unlock(secret: UnlockSecret): Promise<void> {
      // The web opens the key here, never in a component, so it only ever
      // exists inside this closure. The passphrase derives a KEK, which opens
      // the account's wrap; an unfinished signup gets its key and door now.
      if (!secret.kdfParams || !secret.accountId) {
        throw new Error("the web app needs the account id and KDF parameters to unlock");
      }
      const accountId = secret.accountId;
      const newKey = await openContentKey(
        {
          listWraps: api.account.keyWraps,
          createPassphraseWrap: api.account.createPassphraseWrap,
          hasNotes: async () => (await api.notes.list({ include_deleted: true })).length > 0,
        },
        { passphrase: secret.passphrase, accountId, kdfParams: secret.kdfParams },
      );
      if (!(await takeKey(newKey, accountId))) throw new TransportLockedError();
      await vault.openRecord();
      lockedHere = false;
      forgetTabLock();
      setUnlocked(true);
      lastTouch = now();
      await keepKey(newKey, accountId);
    },
    async resume({ accountId, timeoutMs, unlockedElsewhere }) {
      resumingFor = accountId;
      if (!kept || key || (lockedHere && !unlockedElsewhere)) return "none";
      const locksBefore = locks;
      // A page waits on this before it shows anything: storage that does not
      // answer leaves it locked rather than blank.
      const record = await Promise.race([
        keptOps.then(() => kept.read()),
        new Promise<undefined>((resolve) => setTimeout(resolve, RESUME_READ_DEADLINE_MS)),
      ]).catch(() => undefined);
      const decision = resumeDecision(record, { accountId, timeoutMs, now: now() });
      if (decision !== "resume" || !record) {
        if (record) onKept((store) => store.clear());
        return decision;
      }
      const opened = await openKept(record).catch(() => null);
      if (!opened) {
        onKept((store) => store.clear());
        return "none";
      }
      // A lock or a passphrase unlock got here first.
      if (locks !== locksBefore || key) {
        opened.fill(0);
        return "none";
      }
      try {
        if (!(await takeKey(opened, accountId))) return "none";
        await vault.openRecord();
      } catch {
        dropKey(opened);
        return "none";
      }
      if (key !== opened) return "none";
      lockedHere = false;
      forgetTabLock();
      setUnlocked(true);
      keptHere = true;
      // Not touched: a reload is not activity, so the lock time runs on from
      // the last activity stored with the key.
      lastTouch = record.lastActive;
      return "resume";
    },
    lastActiveAt: () => (keyAccountId ? lastTouch : null),
    async keptActivity() {
      const accountId = keyAccountId;
      if (!kept || !accountId) return null;
      let record: Awaited<ReturnType<KeptKeyStore["read"]>>;
      try {
        record = await keptOps.then(() => kept.read());
      } catch {
        // Storage that fails says nothing either way.
        return null;
      }
      if (keyAccountId !== accountId) return null;
      if (record?.accountId === accountId) return { lastActive: record.lastActive };
      // Another account's, kept by a sign-in in another tab, which moved the
      // session cookie to that account too.
      if (record) return "other-account";
      return keptHere ? "gone" : null;
    },
    forgetKept: dropKept,
    markActive() {
      const accountId = keyAccountId;
      const at = now();
      if (!accountId || at - lastTouch < TOUCH_EVERY_MS) return;
      lastTouch = at;
      onKept((store) => store.touch(accountId, at));
    },
    changePassphrase: accountActions.changePassphrase,
    deleteAccount: accountActions.deleteAccount,
    forgetDevice: () => vault.forgetRecord(),
    onForgottenElsewhere(listener: () => void): () => void {
      forgottenListeners.add(listener);
      return () => forgottenListeners.delete(listener);
    },
    onSharedKeyMoved(listener: (version: number) => void): () => void {
      keyMovedListeners.add(listener);
      return () => keyMovedListeners.delete(listener);
    },
    lock: lockNow,
    lockShown: (here) =>
      unlocked()
        ? null
        : tabLockFor({ here, accountId: resumingFor, lockedInThisPage: lockedHere }),
    isUnlocked(): boolean {
      return unlocked();
    },
  };
}
