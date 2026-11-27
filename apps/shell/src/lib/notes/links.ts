import type { Frontmatter, FrontmatterValue, NoteMetadata } from "@/lib/api/types";
import { displayNameFromPath } from "@/lib/notes/display-name";
import { IMPORT_RAW_KEY } from "@/lib/notes/frontmatter-yaml";
import { parentFolder } from "@/lib/notes/paths";

/**
 * Links between notes, by name. A link is written `[[Name]]`, `[[folder/Name]]`,
 * `[[Name|shown text]]` or `[[Name#Heading]]` (a trailing `.md` is ignored), and
 * is stored as written: no ids. Everything that reads or writes one goes
 * through here: backlinks, delete warnings, the drawer's outgoing links, the
 * import's counts, and the rewrites that keep links working across a rename
 * or a move.
 *
 * Resolving is case-insensitive. A target with a `/` matches that path;
 * otherwise it matches the notes with that name (an unfiled note by the name it
 * kept). Of several, the linking note's own folder wins, then the shortest
 * path, then the first path alphabetically. A trashed note never matches, and
 * no match means unresolved, which is normal rather than an error.
 */

/** One parsed link. */
export type Link = {
  /** The note it names: a name, or a path when it holds a `/`. */
  readonly target: string;
  /** After `#`: the heading it points into, kept on a rewrite. */
  readonly heading: string | null;
  /** After `|`: the text shown instead of the target, kept on a rewrite. */
  readonly shown: string | null;
};

/** What resolving needs to know of a note. */
export type LinkNote = Pick<NoteMetadata, "note_id" | "path" | "deleted_at"> & {
  readonly unfiled_name?: string;
};

/** A note whose own frontmatter may hold links. */
export type LinkSource = LinkNote & { readonly frontmatter: Frontmatter };

/** The whole value is one link, nothing around it. */
const LINK = /^\[\[([^[\]]*)\]\]$/;

/** `value` as a link, or null when it is not exactly one. */
export function parseLink(value: unknown): Link | null {
  if (typeof value !== "string") return null;
  const m = LINK.exec(value.trim());
  if (!m) return null;
  let inner = m[1] ?? "";
  let shown: string | null = null;
  const bar = inner.indexOf("|");
  if (bar !== -1) {
    shown = inner.slice(bar + 1).trim() || null;
    inner = inner.slice(0, bar);
  }
  let heading: string | null = null;
  const hash = inner.indexOf("#");
  if (hash !== -1) {
    heading = inner.slice(hash + 1).trim() || null;
    inner = inner.slice(0, hash);
  }
  const target = cleanTarget(inner);
  return target ? { target, heading, shown } : null;
}

/** A target as it is matched: no surrounding space or slashes, no `.md`. */
function cleanTarget(raw: string): string {
  return raw
    .trim()
    .replace(/\.md$/i, "")
    .replace(/^\/+|\/+$/g, "")
    .trim();
}

/** A link to `target`, keeping the heading and shown text of `from`. */
export function formatLink(
  target: string,
  from: Pick<Link, "heading" | "shown"> = { heading: null, shown: null },
): string {
  const heading = from.heading ? `#${from.heading}` : "";
  const shown = from.shown ? `|${from.shown}` : "";
  return `[[${target}${heading}${shown}]]`;
}

/** A link found in frontmatter, and the key it is under. */
export type FrontmatterLink = { readonly key: string; readonly link: Link };

/** Keys whose values are never links: the import's kept-aside YAML. */
const NOT_LINKS: ReadonlySet<string> = new Set([IMPORT_RAW_KEY]);

/** The values of one frontmatter entry, one per list item. */
const itemsOf = (value: FrontmatterValue | undefined): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [value];

/** Every link in `frontmatter`, under any key: a value that is one link, or
 *  each item of a list that is one. In key order. */
export function frontmatterLinks(frontmatter: Frontmatter): ReadonlyArray<FrontmatterLink> {
  const out: FrontmatterLink[] = [];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (NOT_LINKS.has(key)) continue;
    for (const item of itemsOf(value)) {
      const link = parseLink(item);
      if (link) out.push({ key, link });
    }
  }
  return out;
}

/** The name a note is linked by: its path's last segment, or the name an
 *  unfiled note kept. Null for a note with neither. */
export function linkName(note: LinkNote): string | null {
  return displayNameFromPath(note.path) ?? note.unfiled_name ?? null;
}

/** Live notes by lower-cased path and by lower-cased name, and by id. */
export type LinkIndex = {
  readonly byPath: ReadonlyMap<string, ReadonlyArray<LinkNote>>;
  readonly byName: ReadonlyMap<string, ReadonlyArray<LinkNote>>;
  readonly byId: ReadonlyMap<string, LinkNote>;
};

/** One index per notes list: the lists the app holds keep their identity
 *  until something changes, so every panel reading one shares the work. */
const indexes = new WeakMap<ReadonlyArray<LinkNote>, LinkIndex>();

/** The index of the live notes in `notes`. Trashed ones are left out, so they
 *  never match. */
export function linkIndex(notes: ReadonlyArray<LinkNote>): LinkIndex {
  const cached = indexes.get(notes);
  if (cached) return cached;
  const byPath = new Map<string, LinkNote[]>();
  const byName = new Map<string, LinkNote[]>();
  const byId = new Map<string, LinkNote>();
  const add = (map: Map<string, LinkNote[]>, key: string, note: LinkNote) => {
    const list = map.get(key);
    if (list) list.push(note);
    else map.set(key, [note]);
  };
  for (const note of notes) {
    if (note.deleted_at !== null) continue;
    byId.set(note.note_id, note);
    if (note.path) add(byPath, note.path.toLowerCase(), note);
    const name = linkName(note);
    if (name) add(byName, name.toLowerCase(), note);
  }
  const index: LinkIndex = { byPath, byName, byId };
  indexes.set(notes, index);
  return index;
}

/** Where a note sits for the tie-break: its path, or its name at the root. */
const sortPath = (note: LinkNote) => note.path ?? linkName(note) ?? "";

/**
 * The note `target` names, seen from a note at `fromPath` (null: unfiled), or
 * null when it names none.
 */
export function resolveLink(
  target: string,
  fromPath: string | null,
  index: LinkIndex,
): LinkNote | null {
  const key = cleanTarget(target).toLowerCase();
  if (key.length === 0) return null;
  const candidates = (key.includes("/") ? index.byPath : index.byName).get(key);
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0] ?? null;
  const home = parentFolder(fromPath);
  let best: LinkNote | null = null;
  for (const c of candidates) if (best === null || before(c, best, home)) best = c;
  return best;
}

/** Whether `a` wins over `b` for a link from a note in folder `home`. */
function before(a: LinkNote, b: LinkNote, home: string | null): boolean {
  const aHome = parentFolder(a.path) === home;
  const bHome = parentFolder(b.path) === home;
  if (aHome !== bHome) return aHome;
  const ap = sortPath(a);
  const bp = sortPath(b);
  if (ap.length !== bp.length) return ap.length < bp.length;
  const al = ap.toLowerCase();
  const bl = bp.toLowerCase();
  if (al !== bl) return al < bl;
  if (ap !== bp) return ap < bp;
  return a.note_id < b.note_id;
}

/**
 * The shortest target that resolves to `note` from a note at `fromPath`: its
 * bare name when that does, else its full path. An unfiled note has no path,
 * so its name is the best there is.
 */
export function linkTargetFor(note: LinkNote, fromPath: string | null, index: LinkIndex): string {
  const name = linkName(note);
  if (name && resolveLink(name, fromPath, index)?.note_id === note.note_id) return name;
  return note.path ?? name ?? note.note_id;
}

/** A link in a note's frontmatter, with the note it resolves to, if any. */
export type OutgoingLink = FrontmatterLink & { readonly note: LinkNote | null };

/** Every link in `frontmatter` of a note at `fromPath`, resolved. */
export function outgoingLinks(
  frontmatter: Frontmatter,
  fromPath: string | null,
  index: LinkIndex,
): ReadonlyArray<OutgoingLink> {
  return frontmatterLinks(frontmatter).map(({ key, link }) => ({
    key,
    link,
    note: resolveLink(link.target, fromPath, index),
  }));
}

/**
 * `frontmatter` with each string value, or list item, passed through `change`;
 * null when nothing changed. The import's kept-aside key is left alone.
 */
function mapStrings(
  frontmatter: Frontmatter,
  change: (value: string) => string,
): Frontmatter | null {
  let changed = false;
  const out: Record<string, FrontmatterValue> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    if (NOT_LINKS.has(key)) {
      out[key] = value;
    } else if (typeof value === "string") {
      const next = change(value);
      if (next !== value) changed = true;
      out[key] = next;
    } else if (Array.isArray(value)) {
      const next = value.map(change);
      if (next.some((v, i) => v !== value[i])) changed = true;
      out[key] = next;
    } else {
      out[key] = value;
    }
  }
  return changed ? out : null;
}

/**
 * The frontmatter rewrites a change of paths, names or trash state needs so
 * links keep pointing where they did. `before` and `after` are the same notes
 * either side of the change. A link on a live note that resolved to a note
 * before, which is still live and which it would not resolve to afterwards, is
 * rewritten to that note's shortest target, keeping its heading and shown
 * text. Links that still resolve the same, and unresolved ones, are left
 * alone. Keyed by note id; only notes that change are in it.
 */
export function planLinkRewrites(
  before: ReadonlyArray<LinkSource>,
  after: ReadonlyArray<LinkSource>,
): ReadonlyMap<string, Frontmatter> {
  const was = linkIndex(before);
  const now = linkIndex(after);
  const beforeById = new Map(before.map((n) => [n.note_id, n]));
  const out = new Map<string, Frontmatter>();
  for (const note of after) {
    if (note.deleted_at !== null) continue;
    const prior = beforeById.get(note.note_id);
    if (!prior || frontmatterLinks(note.frontmatter).length === 0) continue;
    const next = mapStrings(note.frontmatter, (value) => {
      const link = parseLink(value);
      if (!link) return value;
      const meant = resolveLink(link.target, prior.path, was);
      if (!meant) return value;
      const target = now.byId.get(meant.note_id);
      if (!target) return value;
      if (resolveLink(link.target, note.path, now)?.note_id === target.note_id) return value;
      return formatLink(linkTargetFor(target, note.path, now), link);
    });
    if (next) out.set(note.note_id, next);
  }
  return out;
}

/**
 * The one-time move from links by id to links by name: every frontmatter
 * value, or list item, on a live note that equals a live note's id becomes a
 * link to that note's shortest target. The id of a note that is missing or
 * trashed is left as it is. Running it again finds nothing.
 */
export function planIdLinkMigration(
  notes: ReadonlyArray<LinkSource>,
): ReadonlyMap<string, Frontmatter> {
  const index = linkIndex(notes);
  const out = new Map<string, Frontmatter>();
  for (const note of notes) {
    if (note.deleted_at !== null) continue;
    const next = mapStrings(note.frontmatter, (value) => {
      const target = index.byId.get(value);
      return target ? formatLink(linkTargetFor(target, note.path, index)) : value;
    });
    if (next) out.set(note.note_id, next);
  }
  return out;
}
