import type { NoteMetadata } from "@/lib/api/types";

/**
 * Module-level resolution cache: note_id → display name.
 *
 * Exists so ProseMirror NodeViews can resolve names synchronously
 * without Solid signal access. Warmed from the notes store; WS
 * `note.updated` events call `invalidate(noteId)` to evict stale
 * entries so the next read recomputes from fresh metadata.
 *
 * Upsert semantics (no clear-on-warm): callers contribute entries
 * additively. This keeps multiple composers — each potentially
 * `warmCache`-ing a different subset of `availableNotes` — from
 * clobbering each other's entries. Eviction is the explicit
 * responsibility of `invalidate(noteId)` on note-updated/deleted
 * events. A later `warmCache` for the same id overwrites the prior
 * name, which is the rename-wins behaviour we want.
 */
const cache = new Map<string, string>();

export function warmCache(notes: ReadonlyArray<NoteMetadata>): void {
  for (const note of notes) {
    cache.set(note.note_id, resolveDisplayName(note));
  }
}

export function invalidate(noteId: string): void {
  cache.delete(noteId);
}

/** Returns the cached display name, or null if not present. */
export function resolve(noteId: string): string | null {
  return cache.get(noteId) ?? null;
}

/** Test-only: clears the cache so each test starts cold. */
export function _resetCacheForTests(): void {
  cache.clear();
}

export function resolveDisplayName(note: NoteMetadata): string {
  if (note.path) {
    const segs = note.path.split("/").filter(Boolean);
    const tail = segs[segs.length - 1];
    if (tail) return tail;
  }
  return `Note ${note.note_id.slice(-4)}`;
}
