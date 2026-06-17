/**
 * Review working-copy store. The load-bearing piece of the
 * review-in-the-editor flow: when a user edits a proposal before
 * accepting it, their in-progress changes accumulate as a *working copy*
 * keyed by `proposal_id`. The working copy must survive navigating away
 * and back, prev/next between proposals, and a full page reload or tab
 * crash — and it must never write to the vault. Only Accept promotes it
 * (through the existing accept path); Discard throws it away.
 *
 * **Persistence + crypto.** Working copies are persisted client-side in
 * IndexedDB, encrypted under the content key the client already holds
 * (the same key it uses to render the proposal). The server therefore
 * holds only ciphertext, unchanged — no new server state, no posture
 * change. Drafts are per-device by construction. After a reload the user
 * re-derives the content key at unlock, and the same key decrypts the
 * stored blob, so the draft rehydrates.
 *
 * **Lifecycle.** Written on edit (debounced by the caller). Read on
 * opening a proposal in review mode. Deleted on Accept or Discard.
 * Nothing else throws a working copy away — in particular sign-out does
 * not, so re-logging-in to the same account resumes in-progress drafts;
 * a record left by a *different* account simply fails to decrypt and is
 * pruned on read. Tradeoff recorded deliberately: the draft *bodies* are
 * ciphertext at rest (unreadable after sign-out, since the content key is
 * zeroed), but a record's *existence* and its `proposal_id` stay in
 * IndexedDB in plaintext (the IDB key) until Accept/Discard. On a shared
 * device, that someone reviewed proposal X survives sign-out. We accept
 * this: resuming drafts is the point, and no note content leaks.
 *
 * **Save ordering.** Each write runs in its own IndexedDB transaction,
 * so the store does not itself serialise concurrent writes. The caller
 * must serialise saves *per proposal* (await the previous `saveWorkingCopy`
 * before scheduling the next) — the debounced single-writer-per-proposal
 * editor satisfies this. Without it, an older debounced write could land
 * last and clobber a newer one (`updatedAt` records intent but is not
 * enforced here).
 *
 * **Backend.** Auto-selects: IndexedDB in the browser, an in-memory Map
 * elsewhere (SSR, tests). The crypto + serialization path is identical
 * across backends; `setWorkingCopyBackend` lets tests inject a
 * deterministic in-memory backend. Mirrors how `lib/theme.ts` copes with
 * a missing/!browser `localStorage`.
 */

import { getContentKey } from "@/lib/crypto/content-key";
import {
  adForWorkingCopy,
  decryptEnvelope,
  EnvelopeError,
  encryptEnvelope,
} from "@/lib/crypto/envelope";

/** The editable surface of a proposal under review. */
export interface WorkingCopy {
  readonly proposalId: string;
  /** Markdown body as edited by the user. */
  readonly body: string;
  /** Typed frontmatter form values (shape depends on the note type). */
  readonly frontmatter: Record<string, unknown>;
  /** Destination path (new-note proposals); null = unfiled / inherit. */
  readonly path: string | null;
  /** Epoch ms of the last edit. Diagnostics + last-write ordering only. */
  readonly updatedAt: number;
}

/** What we actually seal — `proposalId` is the (plaintext) IDB key + AD. */
type SealedFields = Omit<WorkingCopy, "proposalId">;

/* ───────────────────────────── backend ───────────────────────────── */

/** Minimal string key/value backend. */
export interface WorkingCopyBackend {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
}

const DB_NAME = "mondview";
const STORE_NAME = "review-working-copies";

function createMemoryBackend(): WorkingCopyBackend {
  const store = new Map<string, string>();
  return {
    get: (k) => Promise.resolve(store.get(k)),
    set: (k, v) => {
      store.set(k, v);
      return Promise.resolve();
    },
    delete: (k) => {
      store.delete(k);
      return Promise.resolve();
    },
    keys: () => Promise.resolve([...store.keys()]),
  };
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function createIdbBackend(): WorkingCopyBackend {
  /**
   * Run one request in its own transaction and resolve only once the
   * transaction *commits* (`oncomplete`), not merely when the request
   * succeeds — a `readwrite` request's `onsuccess` fires before commit,
   * so resolving there could report a write as durable that a later
   * abort (e.g. quota at commit time) silently dropped. Resolving on
   * commit keeps the "survives a crash" guarantee honest.
   */
  async function tx<T>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const db = await openDb();
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE_NAME, mode);
        let result: T;
        const req = run(transaction.objectStore(STORE_NAME));
        req.onsuccess = () => {
          result = req.result;
        };
        req.onerror = () => reject(req.error);
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(transaction.error);
        transaction.onerror = () => reject(transaction.error);
      });
    } finally {
      db.close();
    }
  }
  return {
    get: (k) => tx("readonly", (s) => s.get(k) as IDBRequest<string | undefined>),
    set: async (k, v) => {
      await tx("readwrite", (s) => s.put(v, k));
    },
    delete: async (k) => {
      await tx("readwrite", (s) => s.delete(k));
    },
    keys: async () => {
      const keys = await tx("readonly", (s) => s.getAllKeys() as IDBRequest<IDBValidKey[]>);
      return keys.map(String);
    },
  };
}

let backend: WorkingCopyBackend | null = null;

function getBackend(): WorkingCopyBackend {
  if (!backend) {
    backend = typeof indexedDB !== "undefined" ? createIdbBackend() : createMemoryBackend();
  }
  return backend;
}

/** Test seam: inject a deterministic backend, or `null` to re-auto-select. */
export function setWorkingCopyBackend(b: WorkingCopyBackend | null): void {
  backend = b;
}

/* ───────────────────────────── store API ───────────────────────────── */

const decoder = new TextDecoder();

/**
 * Persist (or overwrite) the working copy for a proposal. Requires the
 * content key — without it we can't encrypt, and a plaintext draft on
 * disk would break the posture, so this throws rather than degrading.
 */
export async function saveWorkingCopy(wc: WorkingCopy): Promise<void> {
  const key = getContentKey();
  if (!key) throw new Error("cannot persist a working copy without the content key");
  const sealed: SealedFields = {
    body: wc.body,
    frontmatter: wc.frontmatter,
    path: wc.path,
    updatedAt: wc.updatedAt,
  };
  const envelope = encryptEnvelope(JSON.stringify(sealed), key, adForWorkingCopy(wc.proposalId));
  await getBackend().set(wc.proposalId, envelope);
}

/**
 * Load and decrypt the working copy for a proposal, or `null` if none
 * exists, the content key is absent, or the stored record can't be
 * decrypted/parsed (e.g. it belongs to a different account). An
 * undecryptable record is pruned so it can't accumulate.
 */
export async function loadWorkingCopy(proposalId: string): Promise<WorkingCopy | null> {
  const envelope = await getBackend().get(proposalId);
  if (envelope === undefined) return null;
  const key = getContentKey();
  if (!key) return null;
  try {
    const plain = decryptEnvelope(envelope, key, adForWorkingCopy(proposalId));
    const parsed = JSON.parse(decoder.decode(plain)) as Partial<SealedFields>;
    return {
      proposalId,
      body: typeof parsed.body === "string" ? parsed.body : "",
      frontmatter:
        parsed.frontmatter &&
        typeof parsed.frontmatter === "object" &&
        !Array.isArray(parsed.frontmatter)
          ? parsed.frontmatter
          : {},
      path: typeof parsed.path === "string" ? parsed.path : null,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch (err) {
    // EnvelopeError (wrong key/AD/format) or a JSON parse failure: the
    // record is unusable for this session. Drop it so it doesn't linger.
    if (err instanceof EnvelopeError || err instanceof SyntaxError) {
      await getBackend().delete(proposalId);
      return null;
    }
    throw err;
  }
}

/**
 * Whether a working copy exists for a proposal, without decrypting it.
 * Lets the queue flag "has an in-progress draft" cheaply. A record that
 * exists but can't be decrypted still reads as present here; the
 * authoritative check is `loadWorkingCopy`.
 */
export async function hasWorkingCopy(proposalId: string): Promise<boolean> {
  return (await getBackend().get(proposalId)) !== undefined;
}

/** Remove a proposal's working copy. Called on Accept and on Discard. */
export async function deleteWorkingCopy(proposalId: string): Promise<void> {
  await getBackend().delete(proposalId);
}

/** Remove every working copy. For an explicit "discard all drafts" action. */
export async function clearWorkingCopies(): Promise<void> {
  const b = getBackend();
  const keys = await b.keys();
  await Promise.all(keys.map((k) => b.delete(k)));
}
