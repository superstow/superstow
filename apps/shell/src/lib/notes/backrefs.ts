import type { NoteMetadata } from "@/lib/api/types";
import { frontmatterLinks, linkIndex, resolveLink } from "@/lib/notes/links";

/**
 * Reverse lookup ("Referenced by"). Links live in frontmatter, which the
 * client already holds for every note, so this is a pure scan with no body
 * decryption and no network. A link counts when it resolves to the target
 * (see `links.ts`), under any key.
 */

export type Backref = {
  /** The note that points at the target. */
  readonly note: NoteMetadata;
  /** The frontmatter key on that note carrying the link. */
  readonly key: string;
};

/**
 * Notes whose frontmatter links resolve to `targetId`. A note appears once per
 * matching key, so the caller can group by key. Self-links and deleted notes
 * are skipped.
 */
export function referencedBy(
  targetId: string,
  notes: ReadonlyArray<NoteMetadata>,
): ReadonlyArray<Backref> {
  if (targetId.length === 0) return [];
  const index = linkIndex(notes);
  if (!index.byId.has(targetId)) return [];
  const out: Backref[] = [];
  for (const note of notes) {
    if (note.deleted_at !== null || note.note_id === targetId) continue;
    let lastKey: string | null = null;
    for (const { key, link } of frontmatterLinks(note.frontmatter)) {
      if (key === lastKey) continue;
      if (resolveLink(link.target, note.path, index)?.note_id !== targetId) continue;
      out.push({ note, key });
      lastKey = key;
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
