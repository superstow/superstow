import { errorText } from "@/lib/api/errors";
import type { NoteMetadata } from "@/lib/api/types";
import { displayNameFromPath } from "@/lib/notes/display-name";
import { type Link, linkedPath, nameRefusal } from "@/lib/notes/links";
import { refetchNotes } from "@/lib/notes/store";
import { validatePath } from "@/lib/notes/validate";
import { transport } from "@/lib/transport";

/** Why a note an unresolved link names could not be made, for the person. */
export class LinkedNoteError extends Error {}

/**
 * Make the note an unresolved link names, at the path it gives (a bare or
 * anchored name: the top level), empty. Throws a `LinkedNoteError` saying why
 * when the path cannot be a note's, the name cannot be linked to, or the
 * create fails.
 */
export async function createLinkedNote(link: Pick<Link, "target">): Promise<NoteMetadata> {
  const path = linkedPath(link);
  const issue = validatePath(path)[0];
  if (issue) throw new LinkedNoteError(`Can't make "${path}": ${issue.reason}`);
  const refused = nameRefusal(displayNameFromPath(path) ?? path);
  if (refused) throw new LinkedNoteError(refused);
  try {
    const made = await transport.notes.createNote({ body: "", path, stampDefault: true });
    refetchNotes();
    return made;
  } catch (err) {
    throw new LinkedNoteError(`Couldn't make "${path}"${whyClause(err)}`);
  }
}

/** Why a create failed, as a clause after the note's name, or a full stop
 *  when nothing says why. */
function whyClause(err: unknown): string {
  const why = errorText(err, "");
  return why ? `: ${why}` : ".";
}
