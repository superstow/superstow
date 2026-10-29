/**
 * What note editors leave behind when they close.
 *
 * Leaving a note sends any typing still waiting on the save debounce, but by
 * the time that save fails there is no editor left to show the failure in. The
 * text is kept here, by note id, so the editor can offer it back the next time
 * the note opens. In memory only: a reload drops it, and nothing is written to
 * disk unsealed.
 *
 * The text belongs to the account that typed it. A lock keeps it, so the same
 * account can have it back after unlocking; signing out, or a different account
 * signing in, forgets it. A save that fails after that cannot put it back.
 *
 * Open editors also register here, so locking the vault can wait for their
 * pending saves before it drops the key they need.
 */

import { createSignal } from "solid-js";

/** An edit a closed editor could not save. */
export type KeptEdit = {
  markdown: string;
  /** The snapshot the failed save was built on, so a changed note can be told apart. */
  baseSnapshotId: string;
};

const [kept, setKept] = createSignal<ReadonlyMap<string, KeptEdit>>(new Map());
const openEditorFlushes = new Set<() => Promise<void> | undefined>();
/// The account the kept text belongs to.
let owner: string | null = null;
/// Bumped on every forget, so a keeper handed out before it goes quiet.
let epoch = 0;

/**
 * A function that keeps `edit` as the unsaved edit to `noteId`. Take one while
 * the note is open: once the account is forgotten, it keeps nothing.
 */
export function unsavedEditKeeper(): (noteId: string, edit: KeptEdit) => void {
  const at = epoch;
  return (noteId, edit) => {
    if (at !== epoch) return;
    setKept((prev) => new Map(prev).set(noteId, edit));
  };
}

/** The kept edit for `noteId`, if any. Reactive. */
export function unsavedEdit(noteId: string): KeptEdit | undefined {
  return kept().get(noteId);
}

/** Forget the kept edit for `noteId` (put back or discarded). */
export function clearUnsavedEdit(noteId: string): void {
  if (!kept().has(noteId)) return;
  setKept((prev) => {
    const next = new Map(prev);
    next.delete(noteId);
    return next;
  });
}

/** Drop every kept edit, and stop keepers already handed out from adding more. */
export function forgetUnsavedEdits(): void {
  owner = null;
  epoch += 1;
  setKept(new Map());
}

/**
 * `accountId` is signing in. Text kept for any other account is forgotten
 * first, so it is never offered to this one.
 */
export function claimUnsavedEdits(accountId: string): void {
  if (owner !== accountId) forgetUnsavedEdits();
  owner = accountId;
}

/**
 * Register an open editor's flush. It returns a promise that settles when the
 * editor's saves have, or undefined when nothing is pending or in flight.
 * Returns the unregister function.
 */
export function registerEditorFlush(flush: () => Promise<void> | undefined): () => void {
  openEditorFlushes.add(flush);
  return () => openEditorFlushes.delete(flush);
}

/**
 * Send every open editor's pending save. Undefined when none had anything to
 * send, so a caller can act at once rather than a tick later.
 */
export function flushOpenEditors(): Promise<void> | undefined {
  const pending = [...openEditorFlushes].map((flush) => flush()).filter((p) => p !== undefined);
  if (pending.length === 0) return undefined;
  return Promise.allSettled(pending).then(() => undefined);
}
