import type { NoteMetadata } from "@/lib/api/types";

/**
 * Display-name helpers for notes whose titles are encrypted on the
 * wire. The user-facing name is derived from the plaintext `path` —
 * the trailing segment, which is the routing-visible "filename" — and
 * falls back to a stable id-tail label when no path is set.
 *
 * Two fallback flavours live here:
 *
 * - `noteDisplayName` — generic; sidebar tree, ref-chip resolver. Falls
 *   back to `Note XXXX`.
 * - `composerDisplayName` — the composing surface. Falls back to
 *   `Composer XXXX` so a fresh composer (no path yet) reads
 *   meaningfully in the crumb and the trashed-state card.
 *
 * The path-tail logic itself is shared via `displayNameFromPath` so
 * future consumers can attach their own fallback without re-deriving
 * the segmenting rules.
 */

export function displayNameFromPath(path: string | null): string | null {
  if (!path) return null;
  const tail = path
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .pop();
  return tail ?? null;
}

export function noteDisplayName(meta: NoteMetadata): string {
  return displayNameFromPath(meta.path) ?? `Note ${meta.note_id.slice(-4)}`;
}

export function composerDisplayName(meta: NoteMetadata): string {
  return displayNameFromPath(meta.path) ?? `Composer ${meta.note_id.slice(-4)}`;
}
