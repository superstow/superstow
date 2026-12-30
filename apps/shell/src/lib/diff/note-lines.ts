// Extends the shared tokenizer in place: a note is read here as the editor does.
import "@/lib/editor/markdown-extensions";
import { type Token, tokenizer } from "@/lib/editor/tokenizer";

/**
 * A note's markdown read line by line, for showing a diff of it as the note
 * looks. Which block each line is in comes from the tokenizer the editor loads
 * a note with, so what is drawn is what is saved. Within a line it knows only
 * syntax whose formatted look says exactly what the symbols do. An agent wrote
 * the text: whatever is not sure stays the raw text it is.
 */

/** What a line is in, as the note is read. */
type Block =
  | "text"
  | "heading"
  | "rule"
  | "code"
  | "comment"
  | "html"
  | "math"
  | "table"
  | "footnote"
  /** In no block at all: a link's definition, mostly. The page leaves it out. */
  | "unseen";

export type NoteLine = {
  /** How it may be drawn. "text" and "list" by the symbols it starts with (in
   *  a list, an indent nests), "fence" and "fence-end" as the ends of a plain
   *  code block, and "raw" only as its source. */
  readonly mode: "text" | "list" | "rule" | "code" | "fence" | "fence-end" | "raw";
  readonly block: Block;
  /** How many quotes hold it, not counting those within a list. */
  readonly quotes: number;
  /** Whether a quote, and a list, hold it at any depth. */
  readonly quoted: boolean;
  readonly listed: boolean;
  /** A list item starts on it. */
  readonly item: boolean;
  /** Its whole paragraph, where something in that, such as a code span, runs
   *  over a line's end: any change to it can change how the line reads. */
  readonly runsOver: string;
  /** The level of the `#` heading it is, or 0. */
  readonly heading: number;
};

const EMPTY: NoteLine = {
  mode: "text",
  block: "text",
  quotes: 0,
  quoted: false,
  listed: false,
  item: false,
  runsOver: "",
  heading: 0,
};
/** A line of a note that takes too long to read: nothing is known of it. */
export const UNREAD: NoteLine = { ...EMPTY, mode: "raw" };

/** The most lines read. */
const MAX_LINES = 200_000;
/** For each line that could open a comment or a formula the tokenizer looks
 *  through the lines after it for the end, so a note of nothing else would
 *  take minutes: the most lines it may look at in all. */
const MAX_LOOKS = 50_000_000;
const OPENS_LONG = /^[\s>*+\-\d.)]*(?:%%|\$\$)/;
/** For each `[` in a paragraph the tokenizer can look through the rest of it
 *  for the end: the most characters it may look at in all. */
const MAX_BRACKET_LOOKS = 250_000_000;

/** The blocks that hold no other: what each token of one is. */
const LEAVES: Readonly<Record<string, Block>> = {
  paragraph_open: "text",
  heading_open: "heading",
  hr: "rule",
  fence: "code",
  code_block: "code",
  raw_block: "html",
  math_block: "math",
  table_open: "table",
  footnote_def: "footnote",
};

/** Whether a paragraph has more than one line, and a symbol of what can run
 *  over the end of one, or be open there. */
const mayRunOver = (content: string) => content.includes("\n") && /[`$%<[*_~=]/.test(content);

/** Whether something in a paragraph, such as a code span, bold or a link's
 *  words, runs over a line's end. Then no line of it says by itself what its symbols do. */
function runsOver(content: string): boolean {
  if (!mayRunOver(content)) return false;
  const parts: Token[] = [];
  tokenizer.inline.parse(content, tokenizer, {}, parts);
  // A break within bold or a link is there, at a level below the paragraph's.
  const breaks = parts.filter((t) => t.level === 0 && /^(?:soft|hard)break$/.test(t.type)).length;
  return breaks !== content.split("\n").length - 1;
}

/** What each of a note's lines is, or null for a note that takes too long to
 *  read. */
export function readLines(lines: ReadonlyArray<string>): ReadonlyArray<NoteLine> | null {
  const long = lines.length > MAX_LINES ? 0 : lines.filter((line) => OPENS_LONG.test(line)).length;
  if (lines.length > MAX_LINES || long * lines.length > MAX_LOOKS) return null;

  const tokens: Token[] = [];
  tokenizer.block.parse(lines.join("\n"), tokenizer, {}, tokens);
  const looks = tokens.reduce(
    (sum, { type, content }) =>
      sum +
      (type === "inline" && mayRunOver(content)
        ? (content.split("[").length - 1) * content.length
        : 0),
    0,
  );
  if (looks > MAX_BRACKET_LOOKS) return null;
  const out: Array<NoteLine | undefined> = new Array(lines.length);
  const items = new Set<number>();
  // What holds the token: a quote or a list, outermost first.
  const holders: Array<"quote" | "list"> = [];
  tokens.forEach((token, n) => {
    if (token.type === "blockquote_open") holders.push("quote");
    else if (/^(?:bullet|ordered)_list_open$/.test(token.type)) holders.push("list");
    else if (/^(?:blockquote|(?:bullet|ordered)_list)_close$/.test(token.type)) holders.pop();
    if (!token.map) return;
    const [from, to] = token.map;
    if (token.type === "list_item_open") items.add(from);
    const leaf = LEAVES[token.type];
    if (!leaf) return;
    const list = holders.indexOf("list");
    const held = {
      quotes: list < 0 ? holders.length : list,
      quoted: holders.includes("quote"),
      listed: list >= 0,
    };
    const comment =
      token.type === "raw_block" &&
      (token.markup === "comment" || token.content.trimStart().startsWith("<!--"));
    const block = comment ? "comment" : leaf;
    const under = leaf === "heading" && !token.markup.startsWith("#");
    const content = tokens[n + 1]?.content ?? "";
    const over = (leaf === "text" || leaf === "heading") && runsOver(content);
    const drawn = (leaf === "text" && !over) || (leaf === "heading" && !under);
    const mode = drawn
      ? held.listed
        ? "list"
        : "text"
      : leaf === "code"
        ? "code"
        : leaf === "rule" && holders.length === 0
          ? "rule"
          : "raw";
    const line: NoteLine = {
      ...held,
      mode,
      block,
      item: false,
      runsOver: over ? content : "",
      heading: leaf === "heading" && !under ? token.markup.length : 0,
    };
    for (let i = from; i < to; i++) out[i] = line;
    // Only the plain form of a fence is drawn: any other keeps its symbols.
    const plain = token.type === "fence" && holders.length === 0 && to - from > 1;
    if (plain && /^```[\w+#.-]*$/.test(lines[from] ?? "") && lines[to - 1] === "```") {
      out[from] = { ...line, mode: "fence" };
      out[to - 1] = { ...line, mode: "fence-end" };
    }
  });
  return lines.map((line, i) => {
    const known = out[i];
    if (known) return items.has(i) ? { ...known, item: true } : known;
    // Between blocks: an empty line, one with a quote's marks and nothing
    // else, or an empty list item.
    const marks = /^(?:> ?)+$/.test(line) ? line.replaceAll(" ", "").length : 0;
    if (marks > 0) return { ...EMPTY, quotes: marks, quoted: true };
    if (line.trim() === "") return EMPTY;
    if (items.has(i)) return { ...EMPTY, mode: "list", listed: true, item: true };
    return { ...EMPTY, mode: "raw", block: "unseen" };
  });
}

/** Blocks whose text is not read as markdown. */
const SOURCE: ReadonlySet<Block> = new Set([
  "code",
  "comment",
  "html",
  "math",
  "table",
  "footnote",
  "unseen",
]);

const NAMES: Readonly<Record<Exclude<Block, "text">, string>> = {
  heading: "part of a heading",
  rule: "a dividing line",
  code: "code",
  comment: "part of a comment",
  html: "HTML source",
  math: "part of a formula",
  table: "part of a table",
  footnote: "part of a footnote",
  unseen: "text the page leaves out",
};

/**
 * What a line that is on both sides is read as once saved, where that is not
 * what it was: "become code", "stop being part of a list"; or null. `edited`
 * is for a line whose own text changed too: its own symbols show, so only
 * coming to or from source is told.
 */
export function readsAnew(was: NoteLine, now: NoteLine, edited: boolean): string | null {
  if (was.block !== now.block && (!edited || SOURCE.has(was.block) || SOURCE.has(now.block))) {
    if (now.block !== "text") return `become ${NAMES[now.block]}`;
    if (was.block !== "text") return `stop being ${NAMES[was.block]}`;
  }
  if (edited) return null;
  if (was.quoted !== now.quoted) return `${now.quoted ? "become" : "stop being"} part of a quote`;
  if (was.listed !== now.listed) return `${now.listed ? "become" : "stop being"} part of a list`;
  if (was.runsOver !== now.runsOver) {
    return "may read differently, as code or other markup that runs over lines changed";
  }
  return null;
}

/** The symbols a line starts with, in the order they come. "spaces" are the
 *  indent past what is drawn. */
export type PrefixPart = {
  readonly kind: "quote" | "indent" | "spaces" | "bullet" | "number" | "task" | "heading";
  readonly text: string;
};

/** The most of a line's nesting that is drawn. What is past it shows as what
 *  it is, or an indent could push the line's words out of sight. */
export const MAX_QUOTES = 3;
export const MAX_INDENT = 12;
const INDENT = new RegExp(` {1,${MAX_INDENT}}(?= *\\S)`, "y");

/** A line's leading symbols, and where the rest of it starts. */
export function readPrefix(
  line: string,
  { mode, quotes, item: starts, heading }: NoteLine,
): { readonly parts: ReadonlyArray<PrefixPart>; readonly length: number } {
  const parts: PrefixPart[] = [];
  let at = 0;
  if (mode !== "text" && mode !== "list") return { parts, length: 0 };
  const take = (kind: PrefixPart["kind"], pattern: RegExp): boolean => {
    pattern.lastIndex = at;
    const text = pattern.exec(line)?.[0];
    if (!text) return false;
    parts.push({ kind, text });
    at += text.length;
    return true;
  };
  while (parts.length < Math.min(quotes, MAX_QUOTES) && take("quote", /> (?=\S)|>$/y));
  if (mode === "list" && take("indent", INDENT)) take("spaces", / +(?=\S)/y);
  const item = starts && (take("bullet", /[-*+] (?=\S)/y) || take("number", /\d{1,9}[.)] (?=\S)/y));
  if (item) take("task", /\[[ xX]\] (?=\S)/y);
  else if (heading > 0 && !parts.some((part) => part.kind === "indent")) {
    take("heading", /#{1,3} (?=\S)/y);
  }
  return { parts, length: at };
}

export type Range = readonly [from: number, to: number];

/** Inline syntax a look can stand for: `marks` are its symbols. */
export type Construct = {
  readonly kind: "strong" | "em" | "code" | "link" | "wikilink";
  readonly from: number;
  readonly to: number;
  readonly marks: ReadonlyArray<Range>;
  /** A link's address, with the brackets it is written in. */
  readonly target?: Range;
};

/** Past this a line is a blob, not prose: it shows raw. */
const MAX_INLINE = 5000;
/** The same for a line that is mostly syntax: every bit of it is parts of the
 *  page to make. This many are fine, and then one in so many characters. */
const FEW_CONSTRUCTS = 12;
const CHARS_PER_CONSTRUCT = 16;

// What comes first wins, as it is read left to right. The first group is text
// that only looks like syntax: an escape, an embed, an image, HTML, a URL.
const INLINE = new RegExp(
  [
    String.raw`(\\.|!\[\[[^\]]*\]\]|!\[[^\[\]]*\]|<[^<>]{1,200}>|https?:\/\/[^\s<>()\[\]*` +
      "`" +
      "]+)",
    "(?<!`)`([^`]+)`(?!`)",
    String.raw`\[\[([^\[\]|]+(?:\|[^\[\]|]+)?)\]\]`,
    String.raw`\[([^\[\]\\]+)\]\(([^\s()<>\[\]\\]+)\)`,
    String.raw`(?<![\p{L}\p{N}*_])(\*\*|__)(?=[^\s*_])((?:(?!__)[^*\\])+?)(?<=\S)\6(?![\p{L}\p{N}*_])`,
    String.raw`(?<![\p{L}\p{N}*_])([*_])(?=[^\s*_])([^*_\\]+?)(?<=[^\s*_])\8(?![\p{L}\p{N}*_])`,
  ].join("|"),
  "gu",
);

const count = (text: string, of: string) => text.split(of).length - 1;

/** The inline syntax in `text`, whose first character is at `offset`. */
export function readInline(text: string, offset = 0): ReadonlyArray<Construct> {
  const out = constructs(text, offset);
  return out.length <= Math.max(FEW_CONSTRUCTS, text.length / CHARS_PER_CONSTRUCT) ? out : [];
}

function constructs(text: string, offset: number): ReadonlyArray<Construct> {
  // A comment or display math in the line: what is in it is not formatted.
  if (text.length > MAX_INLINE || /%%|<!--|\$[^$]*\$/.test(text)) return [];
  const out: Construct[] = [];
  for (const m of text.matchAll(INLINE)) {
    const from = offset + m.index;
    const to = from + m[0].length;
    if (m[2] !== undefined) {
      out.push({
        kind: "code",
        from,
        to,
        marks: [
          [from, from + 1],
          [to - 1, to],
        ],
      });
    } else if (m[3] !== undefined) {
      // `[[Name|words]]` shows its words.
      const shownFrom = from + 2 + (m[3].includes("|") ? m[3].indexOf("|") + 1 : 0);
      out.push({
        kind: "wikilink",
        from,
        to,
        marks: [
          [from, shownFrom],
          [to - 2, to],
        ],
      });
    } else if (m[4] !== undefined) {
      const close = from + 1 + m[4].length;
      out.push({
        kind: "link",
        from,
        to,
        marks: [
          [from, from + 1],
          [close, close + 1],
        ],
        target: [close + 1, to],
      });
      out.push(...constructs(m[4], from + 1).filter((c) => c.kind !== "wikilink"));
    } else {
      const mark = m[6] ?? m[8];
      const inner = m[7] ?? m[9];
      if (mark === undefined || inner === undefined) continue;
      // Half of a code span or a link inside: not emphasis as markdown reads it.
      if (count(inner, "`") % 2 === 1 || count(inner, "[") !== count(inner, "]")) continue;
      out.push({
        kind: mark.length === 2 ? "strong" : "em",
        from,
        to,
        marks: [
          [from, from + mark.length],
          [to - mark.length, to],
        ],
      });
      out.push(...constructs(inner, from + mark.length));
    }
  }
  return out;
}
