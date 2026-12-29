/**
 * The unlocked content key, kept on this device between page loads for as long
 * as the person's lock time allows, so a reload does not ask for the passphrase.
 *
 * The key is sealed with AES-GCM under a WebCrypto key made for it, which is
 * non-extractable: IndexedDB can store it (by structured clone) and this origin
 * can use it, but no script can read its bytes out. Both sit in one IndexedDB
 * record with the account they belong to and the time of the last activity.
 * That keeps the raw key out of storage and out of reach of anything that only
 * copies what storage holds; it is not a secret from this browser profile.
 *
 * Lock, sign-out, Forget this device, a passphrase change and deleting the
 * account all wipe it (through the transport). The idle lock wipes it only when
 * no tab has been in use for the lock time: one tab going idle must not end the
 * reload of another the person is working in. Whether a new page may open it is
 * `resumeDecision`'s rule. A record past it is wiped by whichever page of the
 * app is open, the lock screen and the public pages included (`watchKeptExpiry`),
 * or else by the next page to open.
 */

import { resumeDecision } from "@/lib/idle-lock";

/** What is stored: one record, for one account. */
export type KeptKey = {
  readonly accountId: string;
  /** Non-extractable AES-GCM key the content key is sealed under. */
  readonly wrapKey: CryptoKey;
  readonly iv: Uint8Array<ArrayBuffer>;
  readonly sealed: ArrayBuffer;
  /** Wall-clock milliseconds of the last activity seen in any tab. */
  readonly lastActive: number;
};

/** Where the record lives. Every method settles; none of them throws on a
 *  missing record. */
export interface KeptKeyStore {
  read(): Promise<KeptKey | undefined>;
  write(kept: KeptKey): Promise<void>;
  /** Move `lastActive` on, only if a record for `accountId` is still there:
   *  activity in a tab never brings back a key another tab wiped. */
  touch(accountId: string, at: number): Promise<void>;
  clear(): Promise<void>;
  /** Wipe the record for `accountId` only if its last activity is `periodMs`
   *  (null: never) or more before `now`, read and wiped in one step, so a
   *  touch from another tab cannot land in between. */
  clearIfIdle(accountId: string, periodMs: number | null, now: number): Promise<void>;
}

/** Whether `kept` is `accountId`'s and its lock time has passed by `now`. */
function idleBy(
  kept: KeptKey | undefined,
  accountId: string,
  periodMs: number | null,
  now: number,
): boolean {
  return resumeDecision(kept, { accountId, timeoutMs: periodMs, now }) === "expired";
}

/** Wipe what `store` keeps if its lock time `periodMs` (null: never) has
 *  passed by `now`, whichever account it is for. Needs no session or network,
 *  so it runs offline and on pages that never unlock. */
export async function sweepKept(
  store: KeptKeyStore,
  periodMs: number | null,
  now: number,
): Promise<void> {
  const record = await store.read();
  if (record) await store.clearIfIdle(record.accountId, periodMs, now);
}

/** How often an open page looks: well under the shortest lock time. */
const SWEEP_EVERY_MS = 30_000;

/**
 * Sweep now and then every `everyMs` until stopped, so a key whose lock time
 * passes while a page sits open (on the lock screen, or after the tab in use
 * was closed) is wiped soon after. A hidden tab's timers are throttled, so
 * "soon" can be a minute or more there. No store: nothing to do.
 */
export function watchKeptExpiry(options: {
  readonly store: KeptKeyStore | null;
  readonly periodMs: () => number | null;
  readonly now?: () => number;
  readonly everyMs?: number;
}): () => void {
  const { store } = options;
  if (!store) return () => undefined;
  const now = options.now ?? Date.now;
  const sweep = () => void sweepKept(store, options.periodMs(), now()).catch(() => undefined);
  sweep();
  const timer = setInterval(sweep, options.everyMs ?? SWEEP_EVERY_MS);
  return () => clearInterval(timer);
}

const enc = new TextEncoder();

/** Seal `key` for `accountId`. The account is the associated data, so a record
 *  relabelled for another account will not open. */
export async function sealKept(key: Uint8Array, accountId: string, at: number): Promise<KeptKey> {
  const wrapKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(accountId) },
    wrapKey,
    key as Uint8Array<ArrayBuffer>,
  );
  return { accountId, wrapKey, iv, sealed, lastActive: at };
}

/** Open a kept key. Throws if it was tampered with or relabelled. */
export async function openKept(kept: KeptKey): Promise<Uint8Array> {
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: kept.iv, additionalData: enc.encode(kept.accountId) },
    kept.wrapKey,
    kept.sealed,
  );
  return new Uint8Array(plain);
}

const DB = "superstow-kept-key";
const STORE = "kept";
const RECORD = "current";

/** IndexedDB, in a database of its own. A touch reads and writes in one
 *  transaction, so a wipe either lands before it (and the touch finds nothing)
 *  or after it. */
export function createIdbKeptKeyStore(): KeptKeyStore {
  function openDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("the kept key is blocked"));
    });
  }
  async function tx<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore, done: (value: T) => void) => void,
  ): Promise<T> {
    const db = await openDb();
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        let result: T;
        run(transaction.objectStore(STORE), (value) => {
          result = value;
        });
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
      });
    } finally {
      db.close();
    }
  }
  return {
    read: () =>
      tx<KeptKey | undefined>("readonly", (s, done) => {
        const req = s.get(RECORD);
        req.onsuccess = () => done(req.result as KeptKey | undefined);
      }),
    write: (kept) => tx<void>("readwrite", (s) => void s.put(kept, RECORD)),
    touch: (accountId, at) =>
      tx<void>("readwrite", (s) => {
        const req = s.get(RECORD);
        req.onsuccess = () => {
          const kept = req.result as KeptKey | undefined;
          if (kept && kept.accountId === accountId && at > kept.lastActive) {
            s.put({ ...kept, lastActive: at }, RECORD);
          }
        };
      }),
    clear: () => tx<void>("readwrite", (s) => void s.delete(RECORD)),
    clearIfIdle: (accountId, periodMs, now) =>
      tx<void>("readwrite", (s) => {
        const req = s.get(RECORD);
        req.onsuccess = () => {
          if (idleBy(req.result as KeptKey | undefined, accountId, periodMs, now)) s.delete(RECORD);
        };
      }),
  };
}

/** A store in memory. A test that hands two transports one makes them two page
 *  loads of one browser. */
export function createMemoryKeptKeyStore(): KeptKeyStore & { peek(): KeptKey | undefined } {
  let kept: KeptKey | undefined;
  return {
    peek: () => kept,
    read: () => Promise.resolve(kept),
    write: (next) => {
      kept = next;
      return Promise.resolve();
    },
    touch: (accountId, at) => {
      if (kept && kept.accountId === accountId && at > kept.lastActive) {
        kept = { ...kept, lastActive: at };
      }
      return Promise.resolve();
    },
    clear: () => {
      kept = undefined;
      return Promise.resolve();
    },
    clearIfIdle: (accountId, periodMs, now) => {
      if (idleBy(kept, accountId, periodMs, now)) kept = undefined;
      return Promise.resolve();
    },
  };
}

/** Each page's store, chosen when first used: none where the browser has no
 *  IndexedDB or no WebCrypto, and then every reload asks for the passphrase. */
let storeFactory: () => KeptKeyStore | null = () =>
  typeof indexedDB === "undefined" || !globalThis.crypto?.subtle ? null : createIdbKeptKeyStore();

/** Test seam: the suites run where there is no IndexedDB. */
export function setKeptKeyStoreFactory(factory: () => KeptKeyStore | null): void {
  storeFactory = factory;
}

export const defaultKeptKeyStore = () => storeFactory();
