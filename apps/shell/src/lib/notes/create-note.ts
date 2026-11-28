import type { NoteMetadata } from "@/lib/api/types";
import { markNewNote } from "@/lib/notes/new-note";
import { firstFreePath, TakenPaths } from "@/lib/notes/paths";
import { refetchNotes } from "@/lib/notes/store";
import { UNFILED } from "@/lib/notes/tree";
import { transport } from "@/lib/transport";

/**
 * Make an empty note with no frontmatter in a folder, or at the top level,
 * and mark it as new so its view focuses the title. Returns the new id; the
 * caller navigates to it.
 *
 * "Unfiled" is the explorer's bucket for notes with no folder, not a folder:
 * a note made there has no folder either.
 *
 * In a folder the note is named "untitled", or "untitled 2" and so on when
 * `liveNotes` already has that name there, in any case: the transport writes
 * a path as given, so a taken one would give two rows the same name.
 */
export async function createEmptyNote(
  folderPath: string | null = null,
  liveNotes: ReadonlyArray<NoteMetadata> = [],
): Promise<string> {
  const folder = folderPath === UNFILED ? null : folderPath;
  const taken = new TakenPaths(liveNotes.map((n) => n.path));
  // The transport mints the id, seals the empty body, and folds in the path.
  const created = await transport.notes.createNote({
    body: "",
    path: folder ? firstFreePath(`${folder}/untitled`, taken) : undefined,
  });
  refetchNotes();
  markNewNote(created.note_id);
  return created.note_id;
}
