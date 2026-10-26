/**
 * The note just made from the explorer, so its view can focus the title once.
 * Taken on first read: opening the same note again later, by Back or a tab,
 * leaves focus alone.
 */
let justMade: string | null = null;

export function markNewNote(noteId: string): void {
  justMade = noteId;
}

export function takeNewNote(noteId: string): boolean {
  if (justMade !== noteId) return false;
  justMade = null;
  return true;
}
