import type { Relink } from "@/lib/notes/links";

/**
 * The notes open in an editor in this tab, so a change made elsewhere in the
 * tab that rewrites a note's links (a rename or a move) lands in the open doc,
 * unsaved typing and all, and is saved with it, rather than being written
 * under the editor, where its next save would meet it as a conflict.
 */

type Apply = (relink: Relink) => void;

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

/** Hand `relink` to the editors `noteId` is open in. False when it is open
 *  in none, and the caller rewrites the saved text instead. */
export function relinkOpenEditor(noteId: string, relink: Relink): boolean {
  const set = open.get(noteId);
  if (!set || set.size === 0) return false;
  for (const apply of set) apply(relink);
  return true;
}
