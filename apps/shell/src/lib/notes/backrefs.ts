import type { NoteMetadata } from "@/lib/api/types";
import { frontmatterLinks, linkIndex, parseInner, resolveLink } from "@/lib/notes/links";
import type { TextLink } from "@/lib/notes/text-links";

/**
 * Reverse lookup ("Referenced by"). Frontmatter links are a pure scan of what
 * the client already holds for every note. Links in a note's text are read
 * from the bodies search decrypts (`mentionedIn`). Either counts when it
 * resolves to the target (see `links.ts`).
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

/** A link in another note's text that resolves to the target. */
export type Mention = {
  readonly note: NoteMetadata;
  /** The line it sits on. */
  readonly line: string;
};

/**
 * The links in live notes' text that resolve to `targetId`, from each note's
 * own folder, one per link, in the notes' order. `links` holds each note's
 * text links by id; a note missing from it has not been read yet. Self-links
 * and trashed notes are skipped.
 */
export function mentionedIn(
  targetId: string,
  notes: ReadonlyArray<NoteMetadata>,
  links: ReadonlyMap<string, ReadonlyArray<TextLink>>,
): ReadonlyArray<Mention> {
  if (targetId.length === 0) return [];
  const index = linkIndex(notes);
  if (!index.byId.has(targetId)) return [];
  const out: Mention[] = [];
  for (const note of notes) {
    if (note.deleted_at !== null || note.note_id === targetId) continue;
    for (const { inner, line } of links.get(note.note_id) ?? []) {
      const link = parseInner(inner);
      if (link && resolveLink(link.target, note.path, index)?.note_id === targetId) {
        out.push({ note, line });
      }
    }
  }
  return out;
}
