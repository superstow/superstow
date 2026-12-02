/**
 * Draft storage substrate, for two kinds of text kept on this device: drafts
 * of proposals under review, and text typed in a note that its save has not
 * taken (`note-drafts.ts`, whose records share the store under keys of their
 * own). What follows is about review drafts; a note's go by the same rules.
 *
 * The load-bearing piece of the
 * review-in-the-editor flow: when a user edits a proposal before
 * accepting it, their in-progress changes accumulate as a *draft*
 * keyed by `proposal_id`. The draft must survive navigating away
 * and back, prev/next between proposals, and a full page reload or tab
 * crash — and it must never write to the vault. Only Accept promotes it
 * (through the existing accept path); Discard throws it away.
 *
 * **Persistence + crypto.** Drafts are persisted client-side in
 * IndexedDB, encrypted under the content key the client already holds
 * (the same key it uses to render the proposal). The server therefore
 * holds only ciphertext, unchanged — no new server state, no posture
 * change. Drafts are per-device by construction. After a reload the user
 * re-derives the content key at unlock, and the same key decrypts the
 * stored blob, so the draft rehydrates.
 *
 * **Lifecycle.** Written on edit (debounced by the caller). Read on
 * opening a proposal in review mode. Deleted on Accept or Discard.
 * Nothing else throws a draft away — in particular sign-out does
 * not, so re-logging-in to the same account resumes in-progress drafts;
 * a record left by a *different* account simply fails to decrypt and is
 * pruned on read. Tradeoff recorded deliberately: the draft *bodies* are
 * ciphertext at rest (unreadable after sign-out, since the content key is
 * zeroed), but a record's *existence* and its `proposal_id` stay in
 * IndexedDB in plaintext (the IDB key) until Accept/Discard. On a shared
 * device, that someone reviewed proposal X survives sign-out. We accept
 * this: resuming drafts is the point, and no note content leaks.
 *
 * **Backend.** Auto-selects: IndexedDB in the browser, an in-memory Map
 * elsewhere (SSR, tests). Both store the same opaque strings, so the
 * gateway's seal/unseal path is identical across them;
 * `setDraftBackend` lets tests inject a deterministic in-memory
 * backend. Mirrors how `lib/theme.ts` copes with a missing/!browser
 * `localStorage`.
 *
 * **Where the crypto lives.** This module is the *substrate* only: it
 * moves opaque strings in and out of a key/value store and knows nothing
 * about keys, envelopes, or the draft shape. Sealing and unsealing belongs
 * to `drafts.ts`, which owns the content key privately — the same rule
 * every other ciphertext path follows.
 *
 * **Frozen names.** `DB_NAME`/`STORE_NAME` and the `adForWorkingCopy`
 * builder that binds these records are format-bound: renaming either
 * would orphan every draft already on disk. The TypeScript vocabulary
 * says "draft"; those two strings deliberately do not.
 */

import { createIdbKv, createMemoryKv, type ScannableKv } from "./idb-kv";

/* ───────────────────────────── backend ───────────────────────────── */

/** Minimal string key/value backend. */
export type DraftBackend = ScannableKv;

const DB_NAME = "superstow";
const STORE_NAME = "review-working-copies";

let backend: DraftBackend | null = null;

/**
 * The active backend, lazily auto-selected. Consumed by the transport's
 * `drafts` gateway, which layers seal/unseal over these opaque strings.
 */
export function getDraftBackend(): DraftBackend {
  if (!backend) {
    backend =
      typeof indexedDB !== "undefined" ? createIdbKv(DB_NAME, STORE_NAME) : createMemoryKv();
  }
  return backend;
}

/** Test seam: inject a deterministic backend, or `null` to re-auto-select. */
export function setDraftBackend(b: DraftBackend | null): void {
  backend = b;
}

/**
 * Remove every working copy this browser keeps, for an account that has been
 * deleted. They are sealed, but nothing of a closed account should stay.
 * Best effort: a browser without IndexedDB has nothing to remove.
 */
export function eraseAllDrafts(): Promise<void> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}
