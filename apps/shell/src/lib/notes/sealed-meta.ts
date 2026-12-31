/**
 * A note's metadata as the web app seals it: path and frontmatter in one
 * record, under the content key, bound to the note's id. The record also keeps
 * a `structure` key: the bridge refuses a record without it. It holds nothing
 * but the mark of a note the person made private (`kept_private`).
 *
 * The server stores the sealed bytes and cannot read them, so it cannot check
 * them either. Everything the server used to refuse is refused here, before
 * sealing, and a record that opens but has the wrong shape is refused on the
 * way back in (a bug, or a record from a newer client), rather than half-read.
 */

import type { Access, Frontmatter, NoteStructure } from "@/lib/api/types";
import { frontmatterError } from "./frontmatter-yaml";
import { hasC1, pathError } from "./validate";

export type NoteMeta = {
  readonly path: string | null;
  readonly frontmatter: Frontmatter;
  /** As opened, and unread: no seal carries it forward. See `NoteStructure`. */
  readonly structure: NoteStructure | null;
  /** The person made this note itself private. The note carries their choice, and only
   *  its own setting opens it. Read and written under the content key only. */
  readonly kept_private?: true;
  /** When the note was last edited, on one whose metadata was sealed again only to
   *  write `kept_private`. True while its text is still `head`. Read and written under
   *  the content key only. */
  readonly edited?: { readonly at: string; readonly head: string | null };
  /** While trashed: the note's own level, put back on restore. Its rule leaves
   *  the rules meanwhile, so nothing new at this path can pick it up. */
  readonly trashed_access?: Access;
  /** With no path: the name it had, since a note's name lives in its path. */
  readonly unfiled_name?: string;
  /** Written by an import, set once when the note is created. Sealed with the
   *  rest rather than kept as a column the server can read. */
  readonly imported?: true;
};

/** The record format. A new field that older clients may ignore keeps this
 *  number; a change they would misread bumps it. */
const META_VERSION = 1;

export const EMPTY_META: NoteMeta = { path: null, frontmatter: {}, structure: null };

export class MetaError extends Error {
  override readonly name = "MetaError";
}

/**
 * Refuse metadata the server used to refuse. Throws `MetaError`.
 *
 * `heldPath` is the path the note's row holds now, when it has one. A path
 * with C1 controls was allowed before both sides refused them, so a note that
 * already has one keeps it through a re-seal or a folder move. A new path is
 * held to the full rule where it is typed, imported or created.
 */
export function checkMeta(meta: NoteMeta, heldPath?: string | null): void {
  const pathIssue = pathError(meta.path, { allowC1: hasC1(heldPath) });
  if (pathIssue) throw new MetaError(pathIssue);
  const fmIssue = frontmatterError(meta.frontmatter);
  if (fmIssue) throw new MetaError(fmIssue);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encodeMeta(meta: NoteMeta, heldPath?: string | null): Uint8Array {
  checkMeta(meta, heldPath);
  return serialiseMeta(meta);
}

/** What `structure` holds: four characters either way. So the mark shows in no
 *  record's size, and an un-share, which writes it, fits in an account that is full.
 *  An older app reads both, and writes the first. */
const STRUCTURE = { plain: "null", keptPrivate: "{}  " } as const;

/** The bytes `encodeMeta` seals, without its checks: for measuring a record
 *  before deciding whether to check it at all. */
export function serialiseMeta(meta: NoteMeta): Uint8Array {
  const rest = JSON.stringify({
    path: meta.path,
    frontmatter: meta.frontmatter,
    ...(meta.trashed_access ? { trashed_access: meta.trashed_access } : {}),
    ...(meta.unfiled_name ? { unfiled_name: meta.unfiled_name } : {}),
    ...(meta.imported ? { imported: true } : {}),
    ...(meta.edited ? { edited: meta.edited } : {}),
  });
  // An outline is never carried forward: one an earlier version sealed holds a copy
  // of the note's text, possibly text since deleted.
  const structure = meta.kept_private ? STRUCTURE.keptPrivate : STRUCTURE.plain;
  return encoder.encode(`{"v":${META_VERSION},"structure":${structure},${rest.slice(1)}`);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function decodeEdited(v: unknown): NoteMeta["edited"] {
  if (!isRecord(v) || typeof v.at !== "string" || Number.isNaN(Date.parse(v.at))) return undefined;
  if (v.head !== null && typeof v.head !== "string") return undefined;
  return { at: v.at, head: v.head };
}

export function decodeMeta(bytes: Uint8Array): NoteMeta {
  let raw: unknown;
  try {
    raw = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new MetaError("note metadata is not JSON");
  }
  if (!isRecord(raw) || raw.v !== META_VERSION) {
    throw new MetaError("note metadata is in a format this app does not read");
  }
  const { path, frontmatter, structure, trashed_access, unfiled_name, imported } = raw;
  if (unfiled_name !== undefined && typeof unfiled_name !== "string") {
    throw new MetaError("bad name");
  }
  if (path !== null && typeof path !== "string") throw new MetaError("bad path");
  if (!isRecord(frontmatter)) throw new MetaError("bad frontmatter");
  if (structure !== null && !isRecord(structure)) throw new MetaError("bad structure");
  if (
    trashed_access !== undefined &&
    trashed_access !== "private" &&
    trashed_access !== "shared" &&
    trashed_access !== "trusted"
  ) {
    throw new MetaError("bad trashed level");
  }
  // An outline always had keys, so an empty one is the mark.
  const keptPrivate = structure !== null && Object.keys(structure).length === 0;
  const edited = decodeEdited(raw.edited);
  return {
    path,
    frontmatter: frontmatter as Frontmatter,
    structure: keptPrivate ? null : (structure as NoteStructure | null),
    ...(keptPrivate ? { kept_private: true as const } : {}),
    ...(edited ? { edited } : {}),
    ...(trashed_access ? { trashed_access } : {}),
    ...(unfiled_name ? { unfiled_name } : {}),
    // Any other value is read as not imported, not refused: the bridge lists a
    // note whatever this holds, and a label is no reason to hide a note.
    ...(imported === true ? { imported } : {}),
  };
}
