import type { NoteMetadata } from "@/lib/api/types";

/**
 * Reverse lookup ("Referenced by"). Refs live in plaintext frontmatter, which
 * the client already holds for every note, so this is a pure scan with no body
 * decryption and no network. The same set is what the agent reverse-lookup
 * tool returns server-side.
 */

/** The frontmatter keys whose values point at notes, usually by id. An imported
 *  link that never resolved stays the wikilink string it was written as and
 *  matches no id. The server's reverse lookup reads the same four. */
const REF_KEYS: ReadonlyArray<string> = ["project", "parent", "supersedes", "related"];

export type Backref = {
  /** The note that points at the target. */
  readonly note: NoteMetadata;
  /** The frontmatter key on that note carrying the reference. */
  readonly key: string;
};

/**
 * Notes whose ref keys point at `targetId`. A note appears once per matching
 * key, so the caller can group by key. Self-references and deleted notes are
 * skipped. A value matches whether it is the id or a list holding it.
 */
export function referencedBy(
  targetId: string,
  notes: ReadonlyArray<NoteMetadata>,
): ReadonlyArray<Backref> {
  if (targetId.length === 0) return [];
  const out: Backref[] = [];
  for (const note of notes) {
    if (note.deleted_at !== null || note.note_id === targetId) continue;
    for (const key of REF_KEYS) {
      const value = note.frontmatter[key];
      const hit = Array.isArray(value)
        ? value.some((v) => String(v) === targetId)
        : value != null && String(value) === targetId;
      if (hit) out.push({ note, key });
    }
  }
  return out;
}

/** A group of back-references sharing the same key, for display. */
export type BackrefGroup = {
  readonly key: string;
  readonly notes: ReadonlyArray<NoteMetadata>;
};

/** Group back-references by key, preserving first-seen key order. */
export function groupBackrefs(refs: ReadonlyArray<Backref>): ReadonlyArray<BackrefGroup> {
  const byKey = new Map<string, NoteMetadata[]>();
  for (const ref of refs) {
    const group = byKey.get(ref.key);
    if (group) group.push(ref.note);
    else byKey.set(ref.key, [ref.note]);
  }
  return [...byKey].map(([key, notes]) => ({ key, notes }));
}
