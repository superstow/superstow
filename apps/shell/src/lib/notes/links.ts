import type { Frontmatter, FrontmatterValue, NoteMetadata, SamePath } from "@/lib/api/types";
import { pushInto } from "@/lib/collections";
import { LINK_BRACKETS } from "@/lib/editor/link-syntax";
import { type AccessRule, mayRead, resolveNote } from "@/lib/folders/sharing";
import { displayNameFromPath } from "@/lib/notes/display-name";
import { IMPORT_RAW_KEY } from "@/lib/notes/frontmatter-yaml";
import { leafName, nextFreePath, parentFolder, TakenPaths } from "@/lib/notes/paths";

/**
 * Links between notes, by name. A link is written `[[Name]]`, `[[folder/Name]]`,
 * `[[Name|shown text]]` or `[[Name#Heading]]` (a trailing `.md` is ignored), and
 * is stored as written: no ids. Everything that reads or writes one goes
 * through here: backlinks, delete warnings, the drawer's outgoing links, the
 * import's counts, and the rewrites that keep links working across a rename
 * or a move.
 *
 * The rewrites never put a private note's folder path into a note agents can
 * read: a link the app writes there names a private note by its bare name, or
 * not at all. Links a person types are theirs to write.
 *
 * Resolving is case-insensitive. A target with a `/` matches that path;
 * otherwise it matches the notes with that name (an unfiled note by the name it
 * kept). Of several, the linking note's own folder wins, then the shortest
 * path, then the first path alphabetically. A leading `/` anchors a target at
 * the top level: `[[/Plan]]` is the top-level or unfiled Plan even from a
 * folder that holds a Plan of its own. A trashed note never matches, and no
 * match means unresolved, which is normal rather than an error.
 *
 * A folder, or an older note, may be named with the characters links use (`C#`).
 * No link the app writes holds one: it would end the link there, and the rest of
 * the name would go on as text in whatever note links to it. The link has `-` in
 * its place (`[[C-/Plan]]`), which finds that note when no other has the name.
 */

/** One parsed link. */
export type Link = {
  /** The note it names: a name, or a path when it holds a `/`. A leading `/`
   *  anchors it at the top level. */
  readonly target: string;
  /** After `#`: the heading it points into, kept on a rewrite. */
  readonly heading: string | null;
  /** After `|`: the text shown instead of the target, kept on a rewrite. */
  readonly shown: string | null;
};

/** What resolving needs to know of a note. */
export type LinkNote = Pick<NoteMetadata, "note_id" | "path" | "deleted_at"> & {
  readonly unfiled_name?: string;
  readonly same_path?: SamePath;
};

/** A note whose own frontmatter may hold links. */
export type LinkSource = LinkNote & { readonly frontmatter: Frontmatter };

/** The whole value is one link, nothing around it. */
const LINK = new RegExp(String.raw`^\[\[([^${LINK_BRACKETS}]*)\]\]$`);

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

/** `value` as an embed, a link with `!` in front, or null when it is not
 *  exactly one. Only a rewrite reads these: an embed is not a link. */
function parseEmbed(value: unknown): Link | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.startsWith("![[") ? parseLink(text.slice(1)) : null;
}

/** A target as it is matched: no surrounding space, trailing slash or `.md`,
 *  and at most one leading slash, which is kept as the top-level anchor. */
function cleanTarget(raw: string): string {
  const target = raw.trim().replace(/\.md$/i, "").replace(/\/+$/, "").trim();
  const rest = target.replace(/^\/+/, "").trim();
  if (rest.length === 0) return "";
  return target.startsWith("/") ? `/${rest}` : rest;
}

/** The path a note made for `link` would take: its target without the
 *  top-level anchor, so a bare name or `/Name` lands at the top level. */
export function linkedPath(link: Pick<Link, "target">): string {
  return link.target.replace(/^\/+/, "");
}

/** A link to `target`, keeping the heading and shown text of `from`. */
export function formatLink(
  target: string,
  from: Pick<Link, "heading" | "shown"> = { heading: null, shown: null },
): string {
  return `[[${formatInner(target, from)}]]`;
}

/** `formatLink` without the brackets: what a link in a note's text holds. */
export function formatInner(
  target: string,
  from: Pick<Link, "heading" | "shown"> = { heading: null, shown: null },
): string {
  const heading = from.heading ? `#${from.heading}` : "";
  const shown = from.shown ? `|${from.shown}` : "";
  return `${target}${heading}${shown}`;
}

/** The text between a link's brackets, as a link: null when it names no
 *  note, as `#Heading` (a heading in the same note) does not. */
export function parseInner(inner: string): Link | null {
  return parseLink(`[[${inner}]]`);
}

/** The heading `#Heading` (shown text allowed) points at in the note it is
 *  written in, or null when the text names a note. */
export function sameNoteHeading(inner: string): string | null {
  const bar = inner.indexOf("|");
  const text = (bar === -1 ? inner : inner.slice(0, bar)).trim();
  if (!text.startsWith("#")) return null;
  return text.slice(1).trim() || null;
}

/** The characters link syntax uses, which a note's name cannot hold: a name
 *  with one could never be linked to. */
const LINK_SYNTAX = /[[\]#|^]/;

/** Why a name holding link syntax is refused. */
export const NAME_HAS_LINK_SYNTAX =
  "A name can't contain [ ] # | or ^. They're used for links between notes.";

/** Why a note can't be given `name`, or null when it can. Only what a person
 *  names a note is checked: an existing or imported name stays as it is. */
export function nameRefusal(name: string): string | null {
  return LINK_SYNTAX.test(name) ? NAME_HAS_LINK_SYNTAX : null;
}

/** A path or name as a link to it is written (see the top of the file). */
const linkSpelling = (name: string): string => name.replace(/[[\]#|]/g, "-");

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

/** What a link could name `note` by, shortest first: its name, its path, and
 *  that anchored at the top level. */
function targetsOf(note: LinkNote, name: string): ReadonlyArray<string> {
  const at = note.path ?? name;
  return at === name ? [name, `/${name}`] : [name, at, `/${at}`];
}

/** Live notes by lower-cased path, by lower-cased name, by the name of those
 *  at the top level (a top-level path, or unfiled), and by id. */
export type LinkIndex = {
  readonly byPath: ReadonlyMap<string, ReadonlyArray<LinkNote>>;
  readonly byName: ReadonlyMap<string, ReadonlyArray<LinkNote>>;
  readonly byRootName: ReadonlyMap<string, ReadonlyArray<LinkNote>>;
  readonly byId: ReadonlyMap<string, LinkNote>;
  /** Those whose path or name a link cannot hold, by every target that spells
   *  it (`linkSpelling`), lower-cased. */
  readonly bySpelling: ReadonlyMap<string, ReadonlyArray<LinkNote>>;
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
  const byRootName = new Map<string, LinkNote[]>();
  const byId = new Map<string, LinkNote>();
  const bySpelling = new Map<string, LinkNote[]>();
  for (const note of notes) {
    if (note.deleted_at !== null) continue;
    byId.set(note.note_id, note);
    if (note.path) pushInto(byPath, note.path.toLowerCase(), note);
    const name = linkName(note);
    if (name) {
      pushInto(byName, name.toLowerCase(), note);
      if (parentFolder(note.path) === null) pushInto(byRootName, name.toLowerCase(), note);
      for (const target of targetsOf(note, name)) {
        const spelling = linkSpelling(target);
        if (spelling !== target) pushInto(bySpelling, spelling.toLowerCase(), note);
      }
    }
  }
  const index: LinkIndex = { byPath, byName, byRootName, byId, bySpelling };
  indexes.set(notes, index);
  return index;
}

/**
 * The first new path in `moves` (note id to path) that another live note in
 * `notes` already has, or that two of the moving notes would newly share, or
 * null when every one is free. Matched ignoring case, the way links resolve,
 * since two notes at one path make a link to it ambiguous. A note moving away
 * frees its path, and a move to no path (Unfiled) is never refused. Notes that
 * already share a path (an import keeps both `Plan` and `plan`) may move on
 * together: the move makes no clash that was not there before.
 */
export function takenPath(
  notes: ReadonlyArray<LinkNote>,
  moves: ReadonlyMap<string, string | null>,
): string | null {
  const { byPath, byId } = linkIndex(notes);
  // Each new path, to the path its first note comes from (null: none).
  const landing = new Map<string, string | null>();
  for (const [noteId, path] of moves) {
    if (path === null) continue;
    const key = path.toLowerCase();
    const from = byId.get(noteId)?.path?.toLowerCase() ?? null;
    if (landing.has(key)) {
      const first = landing.get(key);
      if (from === null || first !== from) return path;
      continue;
    }
    landing.set(key, from);
    const there = byPath.get(key);
    if (there?.some((n) => n.note_id !== noteId && !moves.has(n.note_id))) return path;
  }
  return null;
}

/** Why a note can't take `path`: another note is already there. */
export function noteAlreadyThere(path: string): string {
  return `A note named "${displayNameFromPath(path) ?? path}" is already there.`;
}

/**
 * Why a note named for it (by a person or an agent) can't be put at `path`:
 * its name holds link syntax, or another live note in `notes` has the path,
 * compared ignoring case. Null when it can. `noteId` is the note going there,
 * which never clashes with itself.
 */
export function pathRefusal(
  notes: ReadonlyArray<LinkNote>,
  noteId: string,
  path: string,
): string | null {
  const refused = nameRefusal(leafName(path));
  if (refused) return refused;
  const taken = takenPath(notes, new Map([[noteId, path]]));
  return taken === null ? null : noteAlreadyThere(taken);
}

/**
 * `path` if no live note in `notes` but `noteId` has it, else the next free
 * name after it ("plan 2", "plan 3"), compared ignoring case. Never one in
 * `also`: the paths a batch has handed out already.
 */
export function freePath(
  notes: ReadonlyArray<LinkNote>,
  path: string,
  noteId: string | null = null,
  also?: TakenPaths,
): string {
  const { byPath } = linkIndex(notes);
  return nextFreePath(
    path,
    (p) =>
      also?.has(p) === true ||
      (byPath.get(p.toLowerCase())?.some((n) => n.note_id !== noteId) ?? false),
  );
}

/** What the repair of shared paths needs to know of a note. */
export type DatedNote = LinkNote & Pick<NoteMetadata, "created_at">;

/**
 * Where live notes that share a path (compared ignoring case) go so that none
 * does: the oldest keeps it, by `created_at` then id, and each later one takes
 * the next free name. Two tabs or devices can each pass the taken check and
 * save one path; this mends it afterwards. Note id to new path; empty when no
 * two share one. A path in `ruled` (the keys sharing rules are on) is never
 * handed out: a note there would take a folder's level, or put a note rule and
 * a folder rule on one key.
 *
 * Notes at a path a private note shares with one an agent filed all stay: a new
 * name on the agent's would show it that the path was taken, so the person names
 * one of them (`SamePath`).
 */
export function sharedPathRenames(
  notes: ReadonlyArray<DatedNote>,
  ruled: Iterable<string> = [],
): ReadonlyMap<string, string> {
  const groups = new Map<string, Array<{ readonly note: DatedNote; readonly path: string }>>();
  for (const note of notes) {
    if (note.deleted_at !== null || !note.path) continue;
    const key = note.path.toLowerCase();
    pushInto(groups, key, { note, path: note.path });
  }
  const out = new Map<string, string>();
  const taken = new TakenPaths(groups.keys());
  for (const key of ruled) taken.add(key);
  const isTaken = (p: string) => taken.has(p);
  for (const group of groups.values()) {
    if (group.length < 2 || group.some(({ note }) => note.same_path)) continue;
    const [, ...later] = [...group].sort(
      (a, b) =>
        a.note.created_at.localeCompare(b.note.created_at) ||
        a.note.note_id.localeCompare(b.note.note_id),
    );
    for (const { note, path } of later) {
      const next = nextFreePath(path, isTaken);
      taken.add(next);
      out.set(note.note_id, next);
    }
  }
  return out;
}

/** Whether two live notes in `notes` share a path (compared ignoring case) that
 *  `sharedPathRenames` mends. */
export function hasSharedPaths(notes: ReadonlyArray<LinkNote>): boolean {
  for (const group of linkIndex(notes).byPath.values()) {
    if (group.length > 1 && !group.some((n) => n.same_path)) return true;
  }
  return false;
}

/** Where a note sits for the tie-break: its path, or its name at the root. */
const sortPath = (note: LinkNote) => note.path ?? linkName(note) ?? "";

/**
 * The note `target` names, seen from a note at `fromPath` (null: unfiled), or
 * null when it names none. Of two at one path (`SamePath`), the person's own,
 * unless `reader` is "agents": then the one agents can read, which is the only
 * one they know of.
 */
export function resolveLink(
  target: string,
  fromPath: string | null,
  index: LinkIndex,
  reader: SamePath = "private",
): LinkNote | null {
  const key = cleanTarget(target).toLowerCase();
  if (key.length === 0) return null;
  const candidates = candidatesFor(key, index);
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0] ?? null;
  const home = parentFolder(fromPath);
  let best: LinkNote | null = null;
  for (const c of candidates) if (best === null || before(c, best, home, reader)) best = c;
  return best;
}

/** What a link's inner text names: a heading in the note it is written in, a
 *  note (at a heading or not), or a note that is not there. */
export type InnerTarget =
  | { readonly kind: "here"; readonly heading: string }
  | { readonly kind: "note"; readonly note: LinkNote; readonly heading: string | null }
  | { readonly kind: "missing"; readonly link: Link };

/**
 * What the text between a link's brackets names, seen from a note at
 * `fromPath` (null: unfiled). Null when it is no link at all.
 */
export function resolveInner(
  inner: string,
  fromPath: string | null,
  index: LinkIndex,
): InnerTarget | null {
  const own = sameNoteHeading(inner);
  if (own !== null) return { kind: "here", heading: own };
  const link = parseInner(inner);
  if (!link) return null;
  const note = resolveLink(link.target, fromPath, index);
  return note ? { kind: "note", note, heading: link.heading } : { kind: "missing", link };
}

/** The notes a cleaned, lower-cased target could name: those that have it for
 *  their path or name, else those it spells. */
const candidatesFor = (key: string, index: LinkIndex): ReadonlyArray<LinkNote> | undefined =>
  named(key, index) ?? index.bySpelling.get(key);

function named(key: string, index: LinkIndex): ReadonlyArray<LinkNote> | undefined {
  if (!key.startsWith("/")) return (key.includes("/") ? index.byPath : index.byName).get(key);
  const rest = key.slice(1);
  return (rest.includes("/") ? index.byPath : index.byRootName).get(rest);
}

/** Whether `a` wins over `b` for a link from a note in folder `home`. */
function before(a: LinkNote, b: LinkNote, home: string | null, reader: SamePath): boolean {
  const aHome = parentFolder(a.path) === home;
  const bHome = parentFolder(b.path) === home;
  if (aHome !== bHome) return aHome;
  const ap = sortPath(a);
  const bp = sortPath(b);
  if (ap.length !== bp.length) return ap.length < bp.length;
  const al = ap.toLowerCase();
  const bl = bp.toLowerCase();
  if (al !== bl) return al < bl;
  if (a.same_path !== b.same_path) {
    if (a.same_path === reader) return true;
    if (b.same_path === reader) return false;
  }
  if (ap !== bp) return ap < bp;
  return a.note_id < b.note_id;
}

/**
 * The shortest target that resolves to `note` from a note at `fromPath`: its
 * bare name when that does, else its full path, else the same anchored at the
 * top level (a top-level or unfiled note whose name the linking note's own
 * folder also holds). Never one holding link syntax: that is spelt around
 * (`linkSpelling`). Null when no form reaches it: a note with no name to link
 * by, or one sharing its path with another.
 */
export function linkTargetFor(
  note: LinkNote,
  fromPath: string | null,
  index: LinkIndex,
  reader?: SamePath,
): string | null {
  const name = linkName(note);
  if (name === null) return null;
  for (const target of targetsOf(note, name).map(linkSpelling)) {
    if (resolveLink(target, fromPath, index, reader)?.note_id === note.note_id) return target;
  }
  return null;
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
 * Whether a link the app writes from the note `from` to the note `to` would tell agents about a note they cannot read: the linking note
 * is shared or trusted and the target is private, by `rules`.
 */
function exposesPrivate(from: LinkNote, to: LinkNote, rules: ReadonlyArray<AccessRule>): boolean {
  return mayRead(resolveNote(from, rules)) && !mayRead(resolveNote(to, rules));
}

/**
 * The frontmatter rewrites a change of paths, names or trash state needs so
 * links keep pointing where they did. `before` and `after` are the same notes
 * either side of the change, and `rules` are the agent access rules after it.
 * A link on a live note that resolved to a note before, which is still live
 * and which it would not resolve to afterwards, is rewritten to that note's
 * shortest target, keeping its heading and shown text. Links that still
 * resolve the same, unresolved ones, ones a restored note takes back, and ones
 * no target could reach are left alone. So is a link from a note agents can
 * read to a private note that only its path would reach: the path would tell
 * them where it is, so the link keeps its old text, even if that now points
 * elsewhere or nowhere. An embed is rewritten as a link is, keeping its `!`.
 * Keyed by note id; only notes that change are in it. `onLeft` is called for each
 * link the change breaks and leaves so.
 */
export function planLinkRewrites(
  before: ReadonlyArray<LinkSource>,
  after: ReadonlyArray<LinkSource>,
  rules: ReadonlyArray<AccessRule>,
  onLeft?: () => void,
): ReadonlyMap<string, Frontmatter> {
  const was = linkIndex(before);
  const now = linkIndex(after);
  const beforeById = new Map(before.map((n) => [n.note_id, n]));
  const out = new Map<string, Frontmatter>();
  for (const note of after) {
    if (note.deleted_at !== null) continue;
    const prior = beforeById.get(note.note_id);
    if (!prior) continue;
    const next = mapStrings(note.frontmatter, (value) => {
      const embed = parseEmbed(value);
      const link = embed ?? parseLink(value);
      const next = link && relinkTarget(link, prior.path, note, was, now, rules, onLeft);
      return link && next !== null ? `${embed ? "!" : ""}${formatLink(next, link)}` : value;
    });
    if (next) out.set(note.note_id, next);
  }
  return out;
}

/**
 * The target `link` needs after a change, on a note at `priorPath` before it
 * and `note` after: the moved note's shortest target when the link
 * resolved to it before and would not now; null to leave the link. Also null
 * when that target is a private note's path and the linking note is one
 * agents can read, by `rules` (see `planLinkRewrites`). `onLeft` is called when the
 * link no longer reaches the note and is left all the same.
 */
function relinkTarget(
  link: Link,
  priorPath: string | null,
  note: LinkNote,
  was: LinkIndex,
  now: LinkIndex,
  rules: ReadonlyArray<AccessRule>,
  onLeft?: () => void,
): string | null {
  const reader = mayRead(resolveNote(note, rules)) ? "agents" : "private";
  const meant = resolveLink(link.target, priorPath, was, reader);
  if (!meant) return null;
  const target = now.byId.get(meant.note_id);
  if (!target) return null;
  const reached = resolveLink(link.target, note.path, now, reader);
  if (reached?.note_id === target.note_id) return null;
  // A note that was not live before (a restore) takes back the links to
  // its name: restoring is the undo of trashing, so the links that fell
  // through to another note while it was gone return to it.
  if (reached && !was.byId.has(reached.note_id)) return null;
  const next = linkTargetFor(target, note.path, now, reader);
  const named = next === linkSpelling(linkName(target) ?? "");
  if (next === null || (!named && exposesPrivate(note, target, rules))) {
    onLeft?.();
    return null;
  }
  return next;
}

/** Rewrites a link's inner text: its new inner text, or null to leave it. */
export type Relink = (inner: string) => string | null;

/** The notes either side of a change of paths, names or trash state, and
 *  the agent access rules after it. */
export type LinkMove = {
  readonly before: ReadonlyArray<LinkNote>;
  readonly after: ReadonlyArray<LinkNote>;
  readonly rules: ReadonlyArray<AccessRule>;
};

/**
 * `planLinkRewrites` for the links in notes' text: for a note as it is after
 * `move`, how to rewrite each link or embed written in it, by the same rules
 * as a frontmatter link (a heading and shown text are kept, and a private
 * note's path is never written into a note agents can read). Null for a note
 * no link of which could need it: trashed, or new since. `onLeft`: see
 * `planLinkRewrites`.
 */
export function textRelinker(
  move: LinkMove,
  onLeft?: () => void,
): (note: LinkNote) => Relink | null {
  const was = linkIndex(move.before);
  const now = linkIndex(move.after);
  const prior = new Map(move.before.map((n) => [n.note_id, n]));
  return (note) => {
    const from = prior.get(note.note_id);
    if (!from || note.deleted_at !== null) return null;
    return (inner) => {
      const link = parseInner(inner);
      const next = link && relinkTarget(link, from.path, note, was, now, move.rules, onLeft);
      return link && next !== null ? formatInner(next, link) : null;
    };
  };
}

/**
 * The one-time move from links by id to links by name: every frontmatter
 * value, or list item, on a live note that equals a live note's id becomes a
 * link to that note's shortest target. The id of a note that is missing,
 * trashed or has no name to link by is left as it is, so it still works as an
 * id and a later run can convert it once the note is readable. So is the id of
 * a private note on a note agents can read, by `rules`: the id named nothing
 * they could follow, and any name would. Running it again finds nothing.
 */
export function planIdLinkMigration(
  notes: ReadonlyArray<LinkSource>,
  rules: ReadonlyArray<AccessRule>,
): ReadonlyMap<string, Frontmatter> {
  const index = linkIndex(notes);
  const out = new Map<string, Frontmatter>();
  for (const note of notes) {
    if (note.deleted_at !== null) continue;
    const next = mapStrings(note.frontmatter, (value) => {
      const target = index.byId.get(value);
      if (!target || exposesPrivate(note, target, rules)) return value;
      const next = linkTargetFor(target, note.path, index);
      return next === null ? value : formatLink(next);
    });
    if (next) out.set(note.note_id, next);
  }
  return out;
}
