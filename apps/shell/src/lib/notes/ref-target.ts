/**
 * Defence-in-depth check for ref-target navigation. A composer doc
 * could carry a `target_note_id` like `"../signout"` or `"?logout=1"`
 * via a malformed/forged ciphertext; before passing the value to
 * `navigate()`, callers run it through this guard.
 *
 * Note ids in this codebase are id-shaped strings (e.g. `note-XXXXXXXX`),
 * never paths or queries — anything outside `[a-zA-Z0-9_-]` is suspect.
 */
const NOTE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,256}$/;

export function isNavigableNoteId(id: string): boolean {
  return NOTE_ID_PATTERN.test(id);
}
