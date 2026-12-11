/**
 * What note editors leave behind when they close.
 *
 * Leaving a note sends any typing still waiting on the save debounce, but by
 * the time that save fails there is no editor left to show the failure in. The
 * text is kept here, by note id, so the editor can offer it back the next time
 * the note opens. In memory only: a reload drops it, and then the sealed copy on
 * this device (`note-draft.ts`) is what is offered back.
 *
 * The text belongs to the account that typed it, and lasts only until the vault
 * closes: a lock or sign-out forgets it, and so does a different account
 * signing in. A save that fails after that cannot put it back.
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
  /** Some of it was typed while the note was private. Taken as so unless false. */
  readonly typedPrivate?: boolean;
  /** The sealed copy of it on this device, where there is one. */
  draftId?: string;
};

const [kept, setKept] = createSignal<ReadonlyMap<string, KeptEdit>>(new Map());
const openEditorFlushes = new Set<() => Promise<void> | undefined>();
/// The account the kept text belongs to.
let owner: string | null = null;
/// Bumped on every forget, so a keeper handed out before it goes quiet.
let epoch = 0;

/**
 * A function that says whether the session it was asked for in is still this
 * one. False for good after a lock, a sign-out or another account's sign-in.
 */
export function sessionGuard(): () => boolean {
  const at = epoch;
  return () => at === epoch;
}

/**
 * A function that keeps `edit` as the unsaved edit to `noteId`. Take one while
 * the note is open: once the account is forgotten, it keeps nothing.
 */
export function unsavedEditKeeper(): (noteId: string, edit: KeptEdit) => void {
  const stillHere = sessionGuard();
  return (noteId, edit) => {
    if (!stillHere()) return;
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

/// How long a lock or a Forget waits for open editors to save before going on
/// anyway. It must not hang on a slow link; locking drops kept unsaved text with
/// the key, so of a save that fails after this only the sealed copy is left.
export const LOCK_SAVE_WAIT_MS = 5000;

/**
 * Send every open editor's pending save, settling when they have or after
 * `LOCK_SAVE_WAIT_MS`, whichever is first. Undefined when none had anything to
 * send, so a caller can act at once rather than a tick later.
 */
export function flushOpenEditors(): Promise<void> | undefined {
  const pending = [...openEditorFlushes].map((flush) => flush()).filter((p) => p !== undefined);
  if (pending.length === 0) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const capped = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, LOCK_SAVE_WAIT_MS);
  });
  return Promise.race([Promise.allSettled(pending), capped]).then(() => clearTimeout(timer));
}
