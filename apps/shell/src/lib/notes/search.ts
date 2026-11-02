/**
 * Search over notes the browser has already opened.
 *
 * The server holds titles, frontmatter and bodies sealed, so it cannot search
 * them, and a query sent to it would itself be something it could read. The
 * query never leaves the tab: this ranks the decrypted list and bodies here.
 *
 * Every word must appear somewhere in the note (title, frontmatter or body).
 * A word found in the title outranks one found in frontmatter, which outranks
 * one found only in the body; ties go to the most recently changed note.
 */

import type { NoteMetadata } from "@/lib/api/types";

/** More words than this adds nothing a person can see and costs a pass each. */
const MAX_TERMS = 16;
const PATH_WEIGHT = 6;
const FRONTMATTER_WEIGHT = 3;
const BODY_WEIGHT = 1;

export function searchTerms(query: string): ReadonlyArray<string> {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return [...new Set(words)].slice(0, MAX_TERMS);
}

function frontmatterText(note: NoteMetadata): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(note.frontmatter)) {
    parts.push(key);
    if (Array.isArray(value)) parts.push(...value);
    else if (value !== null) parts.push(String(value));
  }
  return parts.join(" ").toLocaleLowerCase();
}

/** A note's score for `terms`, or null when any word is missing. */
export function scoreNote(
  note: NoteMetadata,
  body: string | null,
  terms: ReadonlyArray<string>,
): number | null {
  if (terms.length === 0) return null;
  const path = (note.path ?? note.unfiled_name ?? "").toLocaleLowerCase();
  const fm = frontmatterText(note);
  const text = (body ?? "").toLocaleLowerCase();
  let score = 0;
  for (const term of terms) {
    const weight = path.includes(term)
      ? PATH_WEIGHT
      : fm.includes(term)
        ? FRONTMATTER_WEIGHT
        : text.includes(term)
          ? BODY_WEIGHT
          : 0;
    if (weight === 0) return null;
    score += weight;
  }
  return score;
}

/**
 * Rank `notes` for `query`. `bodyOf` returns a note's decrypted body, or null
 * when it is not available (it still matches on title and frontmatter).
 */
export function rankNotes(
  notes: ReadonlyArray<NoteMetadata>,
  bodyOf: (noteId: string) => string | null,
  query: string,
  limit: number,
): ReadonlyArray<NoteMetadata> {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const scored: Array<{ note: NoteMetadata; score: number }> = [];
  for (const note of notes) {
    const score = scoreNote(note, bodyOf(note.note_id), terms);
    if (score !== null) scored.push({ note, score });
  }
  scored.sort((a, b) => b.score - a.score || b.note.updated_at.localeCompare(a.note.updated_at));
  return scored.slice(0, limit).map((s) => s.note);
}

/**
 * Run `task` over `items` with at most `limit` in flight. Used to fetch bodies
 * for a first search without opening a request per note at once. The first
 * failure starts nothing more, and is thrown only when what was running is done,
 * so nothing goes on after the caller has been told it failed.
 */
export async function eachLimited<T>(
  items: ReadonlyArray<T>,
  limit: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const failures: unknown[] = [];
  const worker = async () => {
    while (next < items.length && failures.length === 0) {
      const item = items[next++] as T;
      try {
        await task(item);
      } catch (err) {
        failures.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failures.length > 0) throw failures[0];
}
