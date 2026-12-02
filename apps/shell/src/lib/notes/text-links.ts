// Extends the shared tokenizer in place: links are read here exactly as the
// editor reads them, by the same rule.
import "@/lib/editor/markdown-extensions";
import { lineStarts } from "@/lib/editor/line-starts";
import { wikilinkEnd } from "@/lib/editor/link-syntax";
import { tokenizer } from "@/lib/editor/tokenizer";

/**
 * Links in a note's text, as the editor reads them: a `wikilink` token from
 * the shared markdown tokenizer, so code spans, code blocks, embeds and
 * escaped brackets are never links. Each one is pinned to where it is written
 * by scanning the lines its block came from, and kept only where that scan
 * finds exactly the links the tokenizer did: a block the scan cannot account
 * for (a link inside math, a comment or raw HTML) still lists its links, but
 * is never rewritten. Embeds (an `embed` token) are read and pinned the same
 * way, on their own so that one never holds back the links beside it, and only
 * for rewriting: an embed is not listed as a link.
 */

/** One link in a note's text. */
export type TextLink = {
  /** The text between the brackets, as the editor holds it: in a table, an
   *  escaped `\|` reads as `|`. */
  readonly inner: string;
  /** The line it sits on, without its quote, list or heading markers. */
  readonly line: string;
  /** Where `[[` starts and `]]` ends in the text, and whether it is in a
   *  table cell; null when it could not be pinned down. */
  readonly at: { readonly start: number; readonly end: number; readonly cell: boolean } | null;
};

/** A link or an embed, as it is written: the tokens the rewrite reads. */
type Kind = "wikilink" | "embed";
type Read = { readonly kind: Kind; readonly inner: string };
type Written = { readonly kind: Kind; readonly link: TextLink };

/** Every link in `body`, in order. */
export function textLinks(body: string): ReadonlyArray<TextLink> {
  return written(body)
    .filter((w) => w.kind === "wikilink")
    .map((w) => w.link);
}

/** Every link and embed in `body`. Those pinned down are in order, and so are
 *  those of one kind. */
function written(body: string): ReadonlyArray<Written> {
  // Most notes hold no link at all: no tokenizing for them.
  if (!body.includes("[[")) return [];
  // Each line's start, as the tokenizer counts lines. Past the last line,
  // readers take `body.length + 1`, so the last line ends where the text does.
  const starts = lineStarts(body);
  const out: Written[] = [];
  let table: { map: [number, number]; reads: Read[] } | null = null;
  for (const token of tokenizer.parse(body, {})) {
    if (token.type === "table_open" && token.map) {
      table = { map: token.map, reads: [] };
      continue;
    }
    if (token.type === "table_close") {
      if (table) place(body, starts, table.map, table.reads, true, out);
      table = null;
      continue;
    }
    if (token.type !== "inline") continue;
    const reads: Read[] = [];
    for (const { type, content } of token.children ?? []) {
      if (type === "wikilink" || type === "embed") reads.push({ kind: type, inner: content });
    }
    if (reads.length === 0) continue;
    if (table) table.reads.push(...reads);
    else if (token.map) place(body, starts, token.map, reads, false, out);
    else {
      const line = tidyLine(token.content);
      for (const { kind, inner } of reads) out.push({ kind, link: { inner, line, at: null } });
    }
  }
  return out;
}

/**
 * `body` with each link and embed passed through `relink`, which gives its new
 * inner text or null to leave it. Null when nothing changed. Code is never
 * touched, nor a link whose place in the text is not certain.
 */
export function relinkText(body: string, relink: (inner: string) => string | null): string | null {
  let out = "";
  let from = 0;
  for (const { link } of written(body)) {
    // Out of order would splice text twice: such a link is left as it is.
    if (!link.at || link.at.start < from) continue;
    const next = relink(link.inner);
    if (next === null || next === link.inner) continue;
    // A `|` written into a table cell would end the cell.
    const written = link.at.cell ? next.replace(/(?<!\\)\|/g, "\\|") : next;
    out += `${body.slice(from, link.at.start)}[[${written}]]`;
    from = link.at.end;
  }
  return from === 0 ? null : out + body.slice(from);
}

/** Push `reads`, the links and embeds of the block on lines `map`, each kind
 *  pinned to where the scan of those lines finds it, or unpinned when it finds
 *  others. */
function place(
  body: string,
  starts: ReadonlyArray<number>,
  map: [number, number],
  reads: ReadonlyArray<Read>,
  cell: boolean,
  out: Written[],
): void {
  const from = starts[map[0]] ?? 0;
  const to = Math.min(body.length, (starts[map[1]] ?? body.length + 1) - 1);
  const found = scan(body, from, to);
  const read = (raw: string) => (cell ? raw.replace(/\\\|/g, "|") : raw);
  const pinned = (kind: Kind) => {
    const theirs = reads.filter((r) => r.kind === kind);
    const ours = found.filter((f) => f.kind === kind);
    return (
      ours.length === theirs.length && ours.every((f, i) => read(f.inner) === theirs[i]?.inner)
    );
  };
  const pins = { wikilink: pinned("wikilink"), embed: pinned("embed") };
  const first = tidyLine(lineText(body, starts, map[0], to));
  for (const { kind, inner } of reads) {
    if (!pins[kind]) out.push({ kind, link: { inner, line: first, at: null } });
  }
  // They come in order, so the line each sits on only moves forward.
  let k = map[0];
  for (const { kind, inner, start, end } of found) {
    if (!pins[kind]) continue;
    while ((starts[k + 1] ?? Number.POSITIVE_INFINITY) <= start) k++;
    out.push({
      kind,
      link: {
        inner: read(inner),
        line: tidyLine(lineText(body, starts, k, to)),
        at: { start, end, cell },
      },
    });
  }
}

/** Line `k` of `body` without its line ending, cut at `limit`. */
function lineText(body: string, starts: ReadonlyArray<number>, k: number, limit: number): string {
  const end = (starts[k + 1] ?? body.length + 1) - 1;
  return body.slice(starts[k] ?? body.length, Math.min(limit, end));
}

/**
 * The links and embeds (`![[`) written in `body[from, to)`, as the tokenizer's
 * link rule reads them: `[[` to the first `]]` on the same line, not empty, and
 * `start` after an embed's `!`. A backslash escapes the next character, and a
 * code span (a run of backticks to the next run of the same length) is skipped.
 */
function scan(
  body: string,
  from: number,
  to: number,
): Array<Read & { readonly start: number; readonly end: number }> {
  const out: Array<Read & { readonly start: number; readonly end: number }> = [];
  let i = from;
  while (i < to) {
    const c = body.charCodeAt(i);
    if (c === 0x5c /* \ */) {
      i += 2;
    } else if (c === 0x60 /* ` */) {
      let run = i;
      while (run < to && body.charCodeAt(run) === 0x60) run++;
      const ticks = body.slice(i, run);
      const close = closingRun(body, ticks, run, to);
      i = close === -1 ? run : close + ticks.length;
    } else if (body.startsWith("[[", i) || body.startsWith("![[", i)) {
      const open = body.charCodeAt(i) === 0x21 ? i + 1 : i;
      const end = wikilinkEnd(body, open + 2, to);
      if (end === -1) {
        i = open + 1;
        continue;
      }
      const kind = open === i ? "wikilink" : "embed";
      out.push({ kind, start: open, end: end + 2, inner: body.slice(open + 2, end) });
      i = end + 2;
    } else {
      i++;
    }
  }
  return out;
}

/** Where a run of exactly `ticks` starts at or after `from`, or -1. */
function closingRun(body: string, ticks: string, from: number, to: number): number {
  for (let at = body.indexOf(ticks, from); at !== -1 && at < to; at = body.indexOf(ticks, at)) {
    let run = at;
    while (run < to && body.charCodeAt(run) === 0x60) run++;
    if (run - at === ticks.length) return at;
    at = run;
  }
  return -1;
}

/** A line as a person reads it in a list: no quote marks, list marker, task
 *  box or heading hashes in front, and not past a sensible length. */
function tidyLine(line: string): string {
  const tidy = line
    .trim()
    .replace(/^(?:>\s*)+/, "")
    .replace(/^(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "")
    .replace(/^#{1,6}\s+/, "")
    .trim();
  return tidy.length > 200 ? `${tidy.slice(0, 197)}...` : tidy;
}
