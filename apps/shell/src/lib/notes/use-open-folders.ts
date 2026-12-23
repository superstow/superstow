import { createEffect, createSignal, onMount } from "solid-js";
import type { NoteMetadata } from "@/lib/api/types";
import { isUnderPath, parentFolder, rewriteDescendantPath } from "@/lib/notes/paths";
import { UNFILED } from "@/lib/notes/tree";
import { applyExpandedFolders, getExpandedFolders } from "@/lib/theme";

/**
 * Which explorer folders are open, kept on this device across launches, with
 * the active note's folder chain opened as it is opened.
 */
export function useOpenFolders(opts: {
  readonly activeNoteId: () => string | null;
  readonly notesById: () => ReadonlyMap<string, NoteMetadata>;
}) {
  const { activeNoteId, notesById } = opts;
  // Folder open state, keyed by folder path, persisted across launches. A
  // folder is open only when its path is in the set — the thoughtful default is
  // collapsed — and the active note's folder chain reveals itself, so opening
  // the app never hides where you are.
  const [openFolders, setOpenFolders] = createSignal<ReadonlySet<string>>(new Set());
  onMount(() => setOpenFolders(new Set(getExpandedFolders())));
  function toggleFolder(path: string) {
    setOpenFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      applyExpandedFolders(next);
      return next;
    });
  }
  function openFolder(path: string) {
    setOpenFolders((prev) => {
      if (prev.has(path)) return prev;
      const next = new Set(prev);
      next.add(path);
      applyExpandedFolders(next);
      return next;
    });
  }
  // Reveal the folder chain of the note being opened (including on launch,
  // when the last route is restored). Pure add — a manual collapse of an
  // unrelated folder is never touched.
  // A note with no folder sits in Unfiled, which opens for it the same way.
  createEffect(() => {
    const id = activeNoteId();
    const note = id ? notesById().get(id) : undefined;
    if (!note || note.deleted_at !== null) return;
    if (note.path === null) openFolder(UNFILED);
    else revealFolder(parentFolder(note.path));
  });
  /** Open a folder and every folder above it. */
  function revealFolder(path: string | null) {
    let folder = path;
    while (folder !== null && folder.length > 0) {
      openFolder(folder);
      folder = parentFolder(folder);
    }
  }
  /** A folder moved: the folders that were open in it stay open at its new
   *  path. */
  function moveOpenFolders(from: string, to: string) {
    setOpenFolders((prev) => {
      if (![...prev].some((p) => isUnderPath(p, from))) return prev;
      const next = new Set(
        [...prev].map((p) =>
          isUnderPath(p, from) ? (rewriteDescendantPath(p, from, to) ?? to) : p,
        ),
      );
      applyExpandedFolders(next);
      return next;
    });
  }

  return {
    openFolders,
    toggleFolder,
    openFolder,
    revealFolder,
    moveOpenFolders,
  };
}
