import type { Relink } from "@/lib/notes/links";

/**
 * The notes open in an editor in this tab, so a change made elsewhere in the
 * tab that rewrites a note's links (a rename or a move) lands in the open doc,
 * unsaved typing and all, and its next save goes over the text that change
 * wrote, rather than meeting it as a conflict.
 */

/** The note's saved text as that change rewrote it: the head it was read from and
 *  the one it made, and whether the note went to another key with it. */
export type RewrittenText = {
  readonly from: string;
  readonly snapshotId: string;
  readonly opCount: number;
  readonly body: string;
  readonly rekeyed: boolean;
};

type Apply = (relink: Relink, written: RewrittenText | null) => void;

const open = new Map<string, Set<Apply>>();

/** Take link rewrites for `noteId` while it is open. Returns the release. */
export function registerOpenEditor(noteId: string, apply: Apply): () => void {
  let set = open.get(noteId);
  if (!set) {
    set = new Set();
    open.set(noteId, set);
  }
  set.add(apply);
  return () => {
    const held = open.get(noteId);
    if (!held) return;
    held.delete(apply);
    if (held.size === 0) open.delete(noteId);
  };
}

/** Hand `relink` to the editors `noteId` is open in, if any. `written`: the note's
 *  text as saved, where that held such a link too. */
export function relinkOpenEditor(
  noteId: string,
  relink: Relink,
  written: RewrittenText | null,
): void {
  for (const apply of open.get(noteId) ?? []) apply(relink, written);
}
