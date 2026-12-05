import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import { NOT_IN_TYPED_LINK } from "@/lib/editor/link-syntax";
import { rankByFuzzy } from "@/lib/notes/fuzzy";
import { type LinkIndex, linkIndex, linkName, linkTargetFor } from "@/lib/notes/links";
import { parentFolder } from "@/lib/notes/paths";

/**
 * Suggestions while a link is typed: `[[` opens a list of notes, `#` after a
 * name lists that note's headings, `|` starts shown text and closes the list.
 * Notes are ranked as Move to ranks folders (`rankByFuzzy`), and what a choice
 * inserts is the shortest target that resolves to that note (`linkTargetFor`),
 * so the link names it from where it is written. Pure: the editor and the
 * frontmatter field each find the open link and insert the choice.
 */

/** A link being typed: its `[[` at `start` in the text before the caret. */
export type OpenLink =
  | { readonly kind: "note"; readonly start: number; readonly query: string }
  | {
      readonly kind: "heading";
      readonly start: number;
      /** The note's name or path, as typed before the `#`. */
      readonly target: string;
      readonly query: string;
    };

/** The last `[[` before the caret, and nothing after it that ends or leaves
 *  the link: no bracket, line break, or atom (an object replacement char). */
const OPEN = new RegExp(String.raw`(?<![!\\])\[\[([^${NOT_IN_TYPED_LINK}\ufffc]*)$`);

/** The link being typed at the end of `before` (the text before the caret),
 *  or null when there is none, or it has reached its shown text. */
export function openLinkAt(before: string): OpenLink | null {
  const m = OPEN.exec(before);
  if (!m) return null;
  const inner = m[1] ?? "";
  if (inner.includes("|")) return null;
  const start = m.index;
  const hash = inner.indexOf("#");
  if (hash === -1) return { kind: "note", start, query: inner };
  const target = inner.slice(0, hash).trim();
  // `[[#Heading` is a heading in the note being written: not a note to find.
  if (target.length === 0) return null;
  return { kind: "heading", start, target, query: inner.slice(hash + 1) };
}

/** What a link's target, heading or shown text cannot hold. */
const UNLINKABLE = new RegExp(`[${NOT_IN_TYPED_LINK}|]`);

/** The names a note's `aliases` key gives it: a list, or a plain string as
 *  one. Trimmed, without blanks, repeats (case ignored) or text a link could
 *  not hold. */
export function aliasesOf(frontmatter: Frontmatter): ReadonlyArray<string> {
  const value = frontmatter.aliases;
  const items: ReadonlyArray<unknown> = Array.isArray(value) ? value : [value];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const alias = item.trim();
    const key = alias.toLowerCase();
    if (alias.length === 0 || UNLINKABLE.test(alias) || seen.has(key)) continue;
    seen.add(key);
    out.push(alias);
  }
  return out;
}

/** A note a link could be made to. */
export type NoteSuggestion = {
  readonly note: NoteMetadata;
  /** The name it is linked by. */
  readonly name: string;
  /** The alias it matched under, when it was one. */
  readonly alias: string | null;
  /** Its folder when another note shares its name ("" for the top level);
   *  null when its name is its own. */
  readonly folder: string | null;
  /** What goes between the brackets. */
  readonly inner: string;
};

/** One way a note can be found: by its name or by one of its aliases. */
type Entry = {
  readonly note: NoteMetadata;
  readonly name: string;
  readonly alias: string | null;
  readonly recency: number;
};

/** One entry list per notes list, as `linkIndex` keeps one index. */
const entryCache = new WeakMap<ReadonlyArray<NoteMetadata>, ReadonlyArray<Entry>>();

function entriesOf(notes: ReadonlyArray<NoteMetadata>): ReadonlyArray<Entry> {
  const cached = entryCache.get(notes);
  if (cached) return cached;
  const out: Entry[] = [];
  for (const note of notes) {
    if (note.deleted_at !== null) continue;
    const name = linkName(note);
    if (name === null) continue;
    const recency = Date.parse(note.updated_at) || 0;
    out.push({ note, name, alias: null, recency });
    for (const alias of aliasesOf(note.frontmatter)) {
      if (alias.toLowerCase() !== name.toLowerCase()) out.push({ note, name, alias, recency });
    }
  }
  entryCache.set(notes, out);
  return out;
}

/** How many notes the list shows. */
export const MAX_SUGGESTIONS = 20;

/**
 * The live notes matching `query`, best first, each once (under its better
 * match), for a link written in a note at `fromPath`. A query with a `/`
 * matches paths; otherwise names and aliases. Nothing typed: the most
 * recently changed first.
 */
export function suggestNotes(
  query: string,
  notes: ReadonlyArray<NoteMetadata>,
  fromPath: string | null,
  limit = MAX_SUGGESTIONS,
): ReadonlyArray<NoteSuggestion> {
  const byPath = query.includes("/");
  const ranked = rankByFuzzy(entriesOf(notes), query.trim(), {
    text: (e) => e.alias ?? (byPath ? (e.note.path ?? e.name) : e.name),
    recency: (e) => e.recency,
  });
  const index = linkIndex(notes);
  const seen = new Set<string>();
  const out: NoteSuggestion[] = [];
  for (const entry of ranked) {
    if (out.length >= limit) break;
    if (seen.has(entry.note.note_id)) continue;
    const suggestion = suggestionFor(entry, fromPath, index);
    if (!suggestion) continue;
    seen.add(entry.note.note_id);
    out.push(suggestion);
  }
  return out;
}

function suggestionFor(
  entry: Entry,
  fromPath: string | null,
  index: LinkIndex,
): NoteSuggestion | null {
  // Null for a note no link could reach, such as one sharing its path.
  const target = linkTargetFor(entry.note, fromPath, index);
  if (target === null) return null;
  const shared = (index.byName.get(entry.name.toLowerCase())?.length ?? 0) > 1;
  return {
    note: entry.note,
    name: entry.name,
    alias: entry.alias,
    folder: shared ? (parentFolder(entry.note.path) ?? "") : null,
    inner: entry.alias === null ? target : `${target}|${entry.alias}`,
  };
}

/** A heading a link could point into. */
export type HeadingSuggestion = {
  readonly heading: string;
  /** What goes between the brackets. */
  readonly inner: string;
};

/** `headings` (a note's, in order) matching `query`, best first, each once,
 *  as links into the note `target` names as typed. */
export function suggestHeadings(
  query: string,
  target: string,
  headings: ReadonlyArray<string>,
  limit = MAX_SUGGESTIONS,
): ReadonlyArray<HeadingSuggestion> {
  const seen = new Set<string>();
  const usable = headings
    .map((h) => h.trim())
    .filter((h) => {
      const key = h.toLowerCase();
      if (h.length === 0 || UNLINKABLE.test(h) || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  return rankByFuzzy(usable, query.trim(), { text: (h) => h, recency: () => 0 })
    .slice(0, limit)
    .map((heading) => ({ heading, inner: `${target}#${heading}` }));
}

/** A change to a text field: replace `from`..`to` with `text`. */
export type TextEdit = { readonly from: number; readonly to: number; readonly text: string };

/** Quoted scalars on a line, whose brackets are text, not lists. */
const QUOTED = /"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'/g;

/** Whether `text` leaves a flow list (`[`) open. */
function inFlowList(text: string): boolean {
  let depth = 0;
  for (const ch of text.replace(QUOTED, "")) {
    if (ch === "[") depth++;
    else if (ch === "]") depth = Math.max(0, depth - 1);
  }
  return depth > 0;
}

/** Whether the text before a value on its line leaves the value at its
 *  start: after `key: `, a list item's `- `, a flow list's `[`, a `,` inside
 *  an open flow list, or nothing (a value continued on its own line). */
function startsValue(prefix: string): boolean {
  const trimmed = prefix.trimEnd();
  if (trimmed.length === 0 || trimmed.endsWith("[")) return true;
  if (trimmed.endsWith(",")) return inFlowList(trimmed);
  if (/(^|\s)-$/.test(trimmed)) return true;
  return trimmed.endsWith(":") && trimmed.length < prefix.length;
}

/**
 * The edit that puts a link to `inner` into YAML text `value`, over the `[[`
 * at `start` up to the caret at `caret` (and any `]]` typed after it). A link
 * that starts a value is quoted, since YAML would read an unquoted `[[` as
 * nested lists; inside an open quote the quote is closed instead. A link in
 * the middle of other text stays as it is.
 */
export function yamlLinkEdit(value: string, start: number, caret: number, inner: string): TextEdit {
  const link = `[[${inner}]]`;
  const to = value.startsWith("]]", caret) ? caret + 2 : caret;
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const prefix = value.slice(lineStart, start);
  const quote = prefix.slice(-1);
  if ((quote === '"' || quote === "'") && startsValue(prefix.slice(0, -1))) {
    const body = quote === '"' ? doubleQuoted(link).slice(1, -1) : link.replaceAll("'", "''");
    const close = value[to] === quote ? "" : quote;
    return { from: start, to, text: `${body}${close}` };
  }
  if (startsValue(prefix)) return { from: start, to, text: doubleQuoted(link) };
  return { from: start, to, text: link };
}

/** `text` as a YAML double-quoted scalar (JSON's escapes are YAML's too). */
const doubleQuoted = (text: string) => JSON.stringify(text);
