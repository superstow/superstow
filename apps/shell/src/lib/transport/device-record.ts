/**
 * What the seal gate must not forget, kept on this device, one record per account.
 *
 * The gate answers synchronously from a mirror of this. A fact is written here
 * before the request it records is sent, and the record is read again before any
 * decision to send, so a reload or another tab cannot lose what a page learned.
 *
 * **Merging.** Two tabs can each hold a copy that is ahead in some field. A merge
 * takes the safer value of each field and never looks at a time: a higher floor,
 * an owed rotation, a revoke, a quarantine. Every field is built so that this is
 * also the way out: an owed rotation ends only by a rotation above the point it
 * was owed from, a pending Disconnect by a landing of that very click, and a
 * quarantine by a release of that very hold. Each of those is a pair of counters
 * that only go up, so the merge is the field-wise maximum, in any order, any number
 * of times, and a tab's stale copy cannot undo what another tab did.
 *
 * **What a tab sees when another tab changed it.** Nothing, until its next read,
 * which comes before every write that seals, wraps or sends a Disconnect, and at
 * every read of the documents. A decision already sent stands. From that read on
 * it answers as the other tab would: a Disconnect there is pending here, its row
 * says so, and shared writes here are refused until it lands.
 *
 * **No record.** With no storage, or a record that will not open, nothing is
 * remembered across a reload, so the gate refuses every shared write. It never
 * falls back to memory alone, and a record that will not open is left as it is.
 */

import type { Folder, FolderSetting, RulesSettings } from "@/lib/api/types";
import {
  type BridgePin,
  DEFAULT_RULES_SETTINGS,
  decodeRulesSettings,
  type VaultDocName,
} from "@/lib/folders/vault-docs";

/** A Disconnect, or a pin the person's Disconnect took with it. */
export type RevokeMarks = {
  /** Clicks of Disconnect. Above `asked`, one is waiting for the sharing lock. */
  readonly clicked: number;
  /** Clicks whose write held the lock. Above `landed`, it is pending. */
  readonly asked: number;
  /** How far a landing has been seen. Zero, and it has not been confirmed gone. */
  readonly landed: number;
  /** The server refused its approve: nobody disconnected it. */
  readonly refused: boolean;
  /** A Disconnect of a pin seen beside it with its key took it too. */
  readonly taken: boolean;
};

type QuarantineMarks = {
  /** Times this note could not be opened. Above `freed`, it is quarantined. */
  readonly held: number;
  /** How far the person's own rule has ended that. */
  readonly freed: number;
};

/** The last this device knows of a note's key. */
type NoteMarks = {
  /** Above `down`, it is on a shared key by this device's own write or read. */
  readonly up: number;
  /** At or above `up`, it was last seen under the content key. */
  readonly down: number;
  /** The key it was last seen under. */
  readonly key: number;
  /** Where it was when last seen under the content key. */
  readonly path: string | null;
};

/** A document's content at the version it was bound to. */
type AtVersion<T> = { readonly at: number; readonly value: T };

export type DeviceRecord = {
  /** The highest shared key this device has seen for the account. */
  readonly floor: number;
  /** A rotation is owed from this version on, until `rotatedTo` reaches past it. */
  readonly owedAt: number;
  /** The highest rotation this device landed. */
  readonly rotatedTo: number;
  /** The highest bound version seen of each document. */
  readonly docs: ReadonlyMap<VaultDocName, number>;
  readonly revoked: ReadonlyMap<string, RevokeMarks>;
  /** Pins seen on one list with one key (see `seal-gate.ts`). */
  readonly sameKey: ReadonlyMap<string, ReadonlySet<string>>;
  readonly quarantine: ReadonlyMap<string, QuarantineMarks>;
  readonly notes: ReadonlyMap<string, NoteMarks>;
  /** The newest pins, rules and folders: what Re-secure sharing writes back. */
  readonly pins: AtVersion<ReadonlyArray<BridgePin>>;
  readonly rules: AtVersion<ReadonlyArray<FolderSetting>>;
  /** The settings the rules document held beside them. */
  readonly ruleSettings: AtVersion<RulesSettings>;
  readonly folders: AtVersion<ReadonlyArray<Folder>>;
};

export const EMPTY_RECORD: DeviceRecord = {
  floor: 0,
  owedAt: 0,
  rotatedTo: 0,
  docs: new Map(),
  revoked: new Map(),
  sameKey: new Map(),
  quarantine: new Map(),
  notes: new Map(),
  pins: { at: 0, value: [] },
  rules: { at: 0, value: [] },
  ruleSettings: { at: 0, value: DEFAULT_RULES_SETTINGS },
  folders: { at: 0, value: [] },
};

function mergeMaps<V>(
  a: ReadonlyMap<string, V>,
  b: ReadonlyMap<string, V>,
  both: (x: V, y: V) => V,
): Map<string, V> {
  const out = new Map(a);
  for (const [k, v] of b) {
    const mine = out.get(k);
    out.set(k, mine === undefined ? v : both(mine, v));
  }
  return out;
}

/** The note's place, from whichever copy holds the last private sighting. Two
 *  copies disagreeing at the same point vouch for nothing. */
function mergeNote(a: NoteMarks, b: NoteMarks): NoteMarks {
  const up = Math.max(a.up, b.up);
  const down = Math.max(a.down, b.down);
  const path =
    a.down === b.down ? (a.path === b.path ? a.path : null) : a.down > b.down ? a.path : b.path;
  if (down >= up) return { up, down, key: 0, path };
  const key = a.up === b.up ? Math.min(a.key, b.key) : a.up > b.up ? a.key : b.key;
  return { up, down, key, path };
}

/** The higher bound version. Equal versions are one document, or a fork, and the
 *  order they are compared in must not change the answer. */
function mergeAt<T>(a: AtVersion<T>, b: AtVersion<T>): AtVersion<T> {
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return JSON.stringify(a.value) <= JSON.stringify(b.value) ? a : b;
}

/** The safer value of every field. Commutative, associative and idempotent. */
export function mergeRecords(a: DeviceRecord, b: DeviceRecord): DeviceRecord {
  const docs = new Map(a.docs);
  for (const [name, v] of b.docs) docs.set(name, Math.max(docs.get(name) ?? 0, v));
  return {
    floor: Math.max(a.floor, b.floor),
    owedAt: Math.max(a.owedAt, b.owedAt),
    rotatedTo: Math.max(a.rotatedTo, b.rotatedTo),
    docs,
    revoked: mergeMaps(a.revoked, b.revoked, (x, y) => ({
      clicked: Math.max(x.clicked, y.clicked),
      asked: Math.max(x.asked, y.asked),
      landed: Math.max(x.landed, y.landed),
      refused: x.refused || y.refused,
      taken: x.taken || y.taken,
    })),
    sameKey: mergeMaps(a.sameKey, b.sameKey, (x, y) => new Set([...x, ...y])),
    quarantine: mergeMaps(a.quarantine, b.quarantine, (x, y) => ({
      held: Math.max(x.held, y.held),
      freed: Math.max(x.freed, y.freed),
    })),
    notes: mergeMaps(a.notes, b.notes, mergeNote),
    pins: mergeAt(a.pins, b.pins),
    rules: mergeAt(a.rules, b.rules),
    ruleSettings: mergeAt(a.ruleSettings, b.ruleSettings),
    folders: mergeAt(a.folders, b.folders),
  };
}

/* ───────────────────────────── the sealed form ───────────────────────────── */

const RECORD_FORMAT = 1;

/**
 * A stable string of the record: what is sealed, and how two copies are compared.
 * `epoch` names this record from its creation to its deletion: a page's copy may be
 * merged only into the one it read, or Forget this device could be undone by a tab
 * that missed it. Apart from the fields above, since it is not a thing to merge.
 */
export function encodeRecord(r: DeviceRecord, epoch = ""): string {
  const sorted = (m: ReadonlyMap<string, unknown>) =>
    [...m].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));
  return JSON.stringify({
    v: RECORD_FORMAT,
    epoch,
    floor: r.floor,
    owedAt: r.owedAt,
    rotatedTo: r.rotatedTo,
    docs: sorted(r.docs),
    revoked: sorted(r.revoked),
    sameKey: sorted(r.sameKey).map(([id, ids]) => [id, [...(ids as ReadonlySet<string>)].sort()]),
    quarantine: sorted(r.quarantine),
    notes: sorted(r.notes),
    pins: r.pins,
    rules: r.rules,
    ruleSettings: r.ruleSettings,
    folders: r.folders,
  });
}

/** Which record this text is of. */
export function recordEpoch(text: string): string {
  const { epoch } = JSON.parse(text) as { epoch?: unknown };
  return typeof epoch === "string" ? epoch : "";
}

/** The record, or a throw: a half-read record would forget something silently. */
export function decodeRecord(text: string): DeviceRecord {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (raw.v !== RECORD_FORMAT) throw new Error("the device record is in another format");
  const count = (v: unknown) => {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      throw new Error("the device record is malformed");
    }
    return v;
  };
  const entries = (v: unknown): ReadonlyArray<readonly [string, never]> => {
    if (!Array.isArray(v)) throw new Error("the device record is malformed");
    return v as ReadonlyArray<readonly [string, never]>;
  };
  function settingsAt(v: unknown): AtVersion<RulesSettings> {
    if (v === undefined) return EMPTY_RECORD.ruleSettings;
    const { at: version, value } = v as AtVersion<unknown>;
    count(version);
    try {
      return { at: version, value: decodeRulesSettings(value) };
    } catch {
      throw new Error("the device record is malformed");
    }
  }
  function at<T>(v: unknown): AtVersion<T> {
    const { at: version, value } = v as AtVersion<T>;
    count(version);
    if (!Array.isArray(value)) throw new Error("the device record is malformed");
    return { at: version, value };
  }
  return {
    floor: count(raw.floor),
    owedAt: count(raw.owedAt),
    rotatedTo: count(raw.rotatedTo),
    docs: new Map(entries(raw.docs).map(([k, v]) => [k as VaultDocName, count(v)])),
    revoked: new Map(
      entries(raw.revoked).map(([k, v]: readonly [string, RevokeMarks]) => [
        k,
        {
          clicked: count(v.clicked),
          asked: count(v.asked),
          landed: count(v.landed),
          refused: v.refused === true,
          taken: v.taken === true,
        },
      ]),
    ),
    sameKey: new Map(
      entries(raw.sameKey).map(([k, v]: readonly [string, ReadonlyArray<string>]) => [
        k,
        new Set(v),
      ]),
    ),
    quarantine: new Map(
      entries(raw.quarantine).map(([k, v]: readonly [string, QuarantineMarks]) => [
        k,
        { held: count(v.held), freed: count(v.freed) },
      ]),
    ),
    notes: new Map(
      entries(raw.notes).map(([k, v]: readonly [string, NoteMarks]) => [
        k,
        {
          up: count(v.up),
          down: count(v.down),
          key: count(v.key),
          path: typeof v.path === "string" ? v.path : null,
        },
      ]),
    ),
    pins: at(raw.pins),
    rules: at(raw.rules),
    // A record from before the settings has none: nothing to write back.
    ruleSettings: settingsAt(raw.ruleSettings),
    folders: at(raw.folders),
  };
}

/* ───────────────────────────── where it is kept ───────────────────────────── */

/** Opaque strings by name: the record is sealed before it gets here. */
export interface DeviceBackend {
  get(name: string): Promise<string | undefined>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
}

/** Apart from the drafts' database: erasing drafts leaves this. */
const DB_NAME = "superstow-device";
const STORE_NAME = "records";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("the device record is blocked"));
  });
}

/** Plain IndexedDB. Resolves when the transaction commits, not when the request
 *  succeeds: a write has to be there before what it records is sent. Its first
 *  write asks the browser to keep the origin's storage: evicted (or Safari's
 *  seven-day wipe), the record is gone and this is silently a new device. Only
 *  asked: a refusal changes nothing the record does. */
export function createIdbBackend(): DeviceBackend {
  let askedToPersist = false;
  function askToPersist(): void {
    if (askedToPersist) return;
    askedToPersist = true;
    globalThis.navigator?.storage?.persist?.().catch(() => undefined);
  }
  async function tx<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await openDb();
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, mode);
        const req = run(transaction.objectStore(STORE_NAME));
        transaction.oncomplete = () => resolve(req.result);
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
      });
    } finally {
      db.close();
    }
  }
  return {
    get: (name) => tx("readonly", (s) => s.get(name) as IDBRequest<string | undefined>),
    set: async (name, value) => {
      askToPersist();
      await tx("readwrite", (s) => s.put(value, name));
    },
    delete: async (name) => {
      await tx("readwrite", (s) => s.delete(name));
    },
  };
}

/** Each page's way to the store, chosen when first used: none where the browser has
 *  no IndexedDB. Null means no record, and the gate refuses shared writes. */
let backendFactory: () => DeviceBackend | null = () =>
  typeof indexedDB === "undefined" ? null : createIdbBackend();

/** Test seam: the suites run where there is no IndexedDB. */
export function setDeviceBackendFactory(factory: () => DeviceBackend | null): void {
  backendFactory = factory;
}

export const defaultDeviceBackend = () => backendFactory();

/** How long one read and write may take, with the lock: past this the record counts
 *  as unavailable for now, and shared writes are refused until one lands. */
export const RECORD_DEADLINE_MS = 5000;

/** How long after that no read is tried, so that a store that hangs costs one write
 *  one deadline, and not every step of it one each. */
export const RECORD_QUIET_MS = 30000;

/** The store did not answer in time. */
export class RecordHungError extends Error {
  override readonly name = "RecordHungError";
}

/** One read, merge and write of the record, inside its Web Lock. Apart from the
 *  sharing lock: this runs inside that one, and they are not re-entrant. */
export function withRecordLock<T>(name: string, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new RecordHungError("the device record did not answer")),
      RECORD_DEADLINE_MS,
    );
  });
  return Promise.race([navigator.locks.request(`superstow-device-${name}`, run), late]).finally(
    () => clearTimeout(timer),
  );
}

const textEncoder = new TextEncoder();

/** The record's name: nothing in this browser's storage says whose it is. */
export async function deviceRecordName(contentKey: Uint8Array, accountId: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    contentKey as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(`superstow device mark${accountId}`),
  );
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}
