/**
 * What keeps an open note's unsaved text from being lost with the page: a sealed
 * copy on this device (`transport.noteDrafts`), and the browser asking before the
 * page is left. Each editor keeps its own copy, removed once its save lands.
 *
 * Nothing here may get in the way of saving: a copy that cannot be written (no
 * storage, no room, a locked vault) is simply not kept.
 */

import { createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { holdLeaveWarning } from "@/lib/leave-warning";
import { sessionGuard } from "@/lib/notes/unsaved-edits";
import { type NoteDraft, transport } from "@/lib/transport";

/// Well under the save's own debounce, so text is on the device before its save goes out.
const DRAFT_DEBOUNCE_MS = 400;
/// The longest typing without a pause goes before a copy is written anyway.
const DRAFT_MAX_WAIT_MS = 3000;
/// Serialising and sealing a large note takes a while, in the way of typing. The
/// slower the last copy was, the longer the pause before the next.
const PAUSE_PER_COST = 25;

/** Held by a page for each copy it is still keeping, so no page offers it meanwhile. */
const lockName = (draftId: string) => `superstow-note-draft-${draftId}`;

/** The drafts some page of this browser is still keeping, by lock name. */
async function heldLocks(): Promise<ReadonlySet<string | undefined>> {
  const locks = await navigator.locks?.query();
  return new Set(locks?.held?.map((lock) => lock.name));
}

function deleteDraft(noteId: string, id: string): Promise<void> {
  // Best effort: one left behind is dropped when the note opens with its text.
  return transport.noteDrafts.delete(noteId, id).catch(() => undefined);
}

export type UnsavedText = Pick<NoteDraft, "body" | "baseSnapshotId" | "typedPrivate">;

export type NoteDraftKeeper = ReturnType<typeof createNoteDraftKeeper>;

/**
 * Keeps the text `unsaved` gives, while there is any. `turnedPrivate` looks at the
 * note again, or is told what the device record says: true when that text has only
 * now to be recorded as typed in private.
 */
export function createNoteDraftKeeper(
  noteId: string,
  unsaved: () => UnsavedText | null,
  turnedPrivate: (inRecord?: boolean) => boolean,
) {
  const id = crypto.randomUUID();
  /// Its text is never sealed for whoever unlocks here next.
  const stillHere = sessionGuard();
  let timer: ReturnType<typeof setTimeout> | null = null;
  /// Changed since the last copy, and when that began.
  let changedAt: number | null = null;
  let cost = 0;
  let written = false;
  let lastWrite: Promise<void> = Promise.resolve();
  /// Older copies this editor has taken over: deleted once its own is on the device.
  const takenOver = new Set<string>();
  let releaseWarning: (() => void) | null = null;
  let releaseLock: (() => void) | null = null;

  function clearTimer() {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function deleteTakenOver(ids: ReadonlyArray<string>) {
    for (const old of ids) {
      takenOver.delete(old);
      void deleteDraft(noteId, old);
    }
  }

  function arm() {
    if (!releaseLock) {
      const held = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      navigator.locks?.request(lockName(id), () => held).catch(() => undefined);
    }
    if (releaseWarning) return;
    releaseWarning = holdLeaveWarning();
    // A reload, a closed tab, or a phone putting the page away.
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
  }

  function disarm() {
    clearTimer();
    changedAt = null;
    releaseWarning?.();
    releaseWarning = null;
    document.removeEventListener("visibilitychange", onHidden);
    window.removeEventListener("beforeunload", flush);
    window.removeEventListener("pagehide", flush);
  }

  function onHidden() {
    if (document.visibilityState === "hidden") flush();
  }

  /** Write what is unsaved now, if it has changed. Sealed before this returns. */
  function flush() {
    clearTimer();
    if (!stillHere()) return;
    if (!turnedPrivate() && changedAt === null) return;
    const started = performance.now();
    const text = unsaved();
    if (!text) return;
    changedAt = null;
    written = true;
    const replaced = [...takenOver];
    const kept = transport.noteDrafts.save({ noteId, id, ...text, updatedAt: Date.now() });
    cost = performance.now() - started;
    lastWrite = kept.then(
      (inRecord) => {
        deleteTakenOver(replaced);
        // Another tab may have made the note private before this was typed.
        if (inRecord) flushIfPrivate();
      },
      () => {
        // Tried again with a later change, or as the page is left.
        changedAt ??= performance.now();
      },
    );
  }

  function flushIfPrivate() {
    if (!stillHere() || !turnedPrivate(true)) return;
    changedAt ??= performance.now();
    flush();
  }

  return {
    id,
    /** The unsaved text changed. */
    changed() {
      arm();
      const now = performance.now();
      changedAt ??= now;
      const pause = Math.min(Math.max(DRAFT_DEBOUNCE_MS, cost * PAUSE_PER_COST), DRAFT_MAX_WAIT_MS);
      const longest = Math.max(DRAFT_MAX_WAIT_MS, cost * PAUSE_PER_COST * 2);
      clearTimer();
      timer = setTimeout(flush, Math.max(0, Math.min(pause, changedAt + longest - now)));
    },
    flush,
    /** This editor now holds the text of `draftId`. */
    takeOver(draftId: string) {
      takenOver.add(draftId);
    },
    /** Nothing is unsaved: it was saved, or thrown away. */
    clear() {
      disarm();
      if (written) {
        const deleted = deleteDraft(noteId, id);
        lastWrite = lastWrite.then(() => deleted);
      }
      written = false;
      deleteTakenOver([...takenOver]);
    },
    /** The editor is done with. What is written stays, for the note's next open, or
     *  the page it is open in now: let go of once the store has it. */
    release() {
      flush();
      disarm();
      void (async () => {
        for (let last: unknown = null; last !== lastWrite; ) {
          last = lastWrite;
          await lastWrite;
        }
        releaseLock?.();
      })();
    },
  };
}

/**
 * Text left unsaved on this device by a page that is gone, to offer back on the
 * note it was typed in. One that says what the note already says is dropped.
 */
export function createDraftOffers(noteId: string, noteBody: () => string) {
  const [drafts, setDrafts] = createSignal<ReadonlyArray<NoteDraft>>([]);
  /// Taken or discarded: never offered, even by a load still running.
  const answered = new Set<string>();
  const closing = new AbortController();
  /// Drafts still held, each asked after once.
  const awaited = new Set<string>();

  /** Look again once whoever holds it lets go: closed, or its page gone. */
  function awaitHolder(draftId: string) {
    if (awaited.has(draftId)) return;
    awaited.add(draftId);
    navigator.locks
      .request(lockName(draftId), { signal: closing.signal }, () => undefined)
      .then(() => {
        awaited.delete(draftId);
        return load();
      })
      .catch(() => undefined);
  }

  async function load() {
    const listed = await transport.noteDrafts.list(noteId);
    const held = await heldLocks();
    if (closing.signal.aborted) return;
    const isHeld = (draft: NoteDraft) => held.has(lockName(draft.id));
    setDrafts(listed.filter((draft) => !answered.has(draft.id) && !isHeld(draft)));
    for (const draft of listed) if (isHeld(draft)) awaitHolder(draft.id);
  }

  // Storage that cannot be read offers nothing.
  onMount(() => void load().catch(() => undefined));
  onCleanup(() => closing.abort());

  /** Stop offering it. */
  function take(draftId: string) {
    answered.add(draftId);
    setDrafts((prev) => prev.filter((draft) => draft.id !== draftId));
  }

  function discard(draftId: string) {
    take(draftId);
    void deleteDraft(noteId, draftId);
  }

  const saved = createMemo(() => drafts().find((draft) => draft.body === noteBody()));
  createEffect(() => {
    const draft = saved();
    if (draft) discard(draft.id);
  });

  return {
    /** The newest one, if any. */
    offer: createMemo(() => drafts().find((draft) => draft !== saved()) ?? null),
    take,
    discard,
  };
}
