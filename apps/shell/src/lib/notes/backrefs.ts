import type { NoteMetadata } from "@/lib/api/types";
import type { FrontmatterField, FrontmatterSchema } from "@/lib/notes/schemas";

/**
 * Reverse lookup for typed relationships ("Referenced by"). Because refs live in
 * plaintext frontmatter — which the client already holds for every note — this
 * is a pure scan with no body decryption and no network. The same set is what
 * the agent reverse-lookup tool returns server-side.
 */

export type Backref = {
  /** The note that points at the target. */
  readonly note: NoteMetadata;
  /** The ref field on that note carrying the reference. */
  readonly field: FrontmatterField;
};

/**
 * Notes whose frontmatter ref fields point at `targetId`. A note appears once
 * per matching ref field (a note linking the target via two fields yields two
 * entries), so the caller can group by field. Self-references and deleted notes
 * are skipped. A note's value matches whether the ref is single-valued (the id)
 * or multi-valued (the id is a member of the list).
 */
export function referencedBy(
  targetId: string,
  notes: ReadonlyArray<NoteMetadata>,
  schemaFor: (type: string) => FrontmatterSchema | null,
): ReadonlyArray<Backref> {
  if (targetId.length === 0) return [];
  const out: Backref[] = [];
  for (const note of notes) {
    if (note.deleted_at !== null || note.note_id === targetId) continue;
    const schema = schemaFor(note.type);
    if (!schema) continue;
    for (const field of schema.fields) {
      if (field.kind !== "ref") continue;
      const value = note.frontmatter[field.key];
      const hit = Array.isArray(value)
        ? value.some((v) => String(v) === targetId)
        : value != null && String(value) === targetId;
      if (hit) out.push({ note, field });
    }
  }
  return out;
}

/** A group of back-references sharing the same ref field, for display. */
export type BackrefGroup = {
  readonly field: FrontmatterField;
  readonly notes: ReadonlyArray<NoteMetadata>;
};

/** Group back-references by their ref field, preserving first-seen field order. */
export function groupBackrefs(refs: ReadonlyArray<Backref>): ReadonlyArray<BackrefGroup> {
  const byKey = new Map<string, { field: FrontmatterField; notes: NoteMetadata[] }>();
  for (const ref of refs) {
    let group = byKey.get(ref.field.key);
    if (!group) {
      group = { field: ref.field, notes: [] };
      byKey.set(ref.field.key, group);
    }
    group.notes.push(ref.note);
  }
  return [...byKey.values()];
}
