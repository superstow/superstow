import {
  defaultMarkdownParser,
  defaultMarkdownSerializer,
  MarkdownSerializer,
  type ParseSpec,
} from "prosemirror-markdown";
import { Fragment, Mark, type Node as PMNode } from "prosemirror-model";
import { TableMap } from "prosemirror-tables";
import { wikilinkEnd } from "./link-syntax";
import { oneLine, schema } from "./schema";
import { type Token, tokenizer } from "./tokenizer";

/// A formula or comment can span a soft break in a paragraph, and keeps it when
/// the paragraph becomes a heading. A heading is one line, so there the break
/// is written as a space; otherwise the next load would split the heading.
function oneLineInHeading(parent: PMNode, source: string): string {
  return parent.type.name === "heading" ? source.replace(/\s*\n\s*/g, " ") : source;
}

/// A formula's TeX folded onto one line, for a heading or a table cell, so it
/// still loads as a formula: no space just inside its `$`s, no lone backslash
/// escaping the closing one (an even run is TeX's line break), and `{}`
/// (nothing, in TeX) if that leaves it empty. One already on one line loaded
/// as it is.
function oneLineTex(tex: string): string {
  if (!tex.includes("\n")) return tex;
  let line = tex.replace(/\s*\n\s*/g, " ").trim();
  if ((/\\*$/.exec(line)?.[0].length ?? 0) % 2 === 1) line = line.slice(0, -1).trimEnd();
  return line || "{}";
}

/**
 * Escapes what would start a block on a line inside a paragraph, beyond the
 * serializer's own start-of-line escapes (`#`, `-`, `+`, `*`, `>`, `1.`): an
 * ordered `1)` marker, a setext underline (`===`, or `---` after a space), display math, a `%%` comment and
 * a table's delimiter row. Then any line that would still start a block (an
 * HTML block, a marker after a space) has its first character escaped. Inline
 * HTML (`<kbd>`) cannot end a paragraph, so it is left as it is: escaping it
 * would show it as text in tools that render HTML. `line` has already been
 * through `esc`.
 */
function escapeLineStart(line: string): string {
  let escaped = line
    .replace(/^(\s*\d+)\)/, "$1\\)")
    .replace(/^(\s*)(=+\s*|-+\s*)$/, "$1\\$2")
    .replace(/^(\s*)(\$\$|%%)/, "$1\\$2");
  if (/^\s*[|:-][\s|:-]*$/.test(escaped) && escaped.includes("|")) {
    escaped = escaped.replace(/^(\s*)/, "$1\\");
  }
  return /^\s*[<|:\-+*>=#`~$%[_]/.test(escaped) && startsBlock(escaped)
    ? escaped.replace(/^(\s*)/, "$1\\")
    : escaped;
}

/**
 * Whether `line`, written after a paragraph's first line, starts a block of its
 * own or makes the paragraph a setext heading.
 */
function startsBlock(line: string): boolean {
  const top = tokenizer
    .parse(`x\n${line}`, {})
    .filter((t) => t.block && t.level === 0 && t.nesting !== -1);
  return top.length > 1 || top[0]?.type !== "paragraph_open";
}

/**
 * Whether `line`, at the start of a paragraph, would load as an HTML block.
 * Text the person typed is escaped there, so it loads back as the text it was;
 * HTML loaded from a file is a raw block, never text, so it never comes here.
 */
function startsHtmlBlock(line: string): boolean {
  if (!/^\s*</.test(line)) return false;
  const top = tokenizer.parse(line, {}).find((t) => t.block && t.level === 0);
  return top?.type === "raw_block" && top.markup === "html";
}

/// The first block of the task item being written: its first line starts
/// with the item's `[ ] `, not with its own text.
let taskFirstBlock: PMNode | null = null;

/**
 * A `$` typed as text is written `\$` only where the inline math rule would
 * read it as opening or closing a formula (`costs $5-$10`), so a price that
 * never loads as math (`$5 and $10`) keeps its spelling. One that starts a
 * line followed by another `$` (text, or a formula's) would open display math:
 * on a later line it always splits the paragraph, so it is escaped; on the
 * block's first line only when the note has a line that can close it, which
 * `writeMarkdown` checks.
 */
type Dollars = { display: boolean; opener: boolean };
type SerializerInternals = {
  atBlockStart: boolean;
  options: { dollars?: Dollars; cell?: boolean };
};
/** `differs` when escaping display-math openers changes what is escaped. */
type DollarPlan = {
  starts: number[];
  inline: Set<number>;
  display: Set<number>;
  differs: boolean;
};

const TYPED = "\uFDD0";
const plans = new WeakMap<PMNode, DollarPlan | null>();

/** Escapes the textblock's dollar signs that need it, in order, for child `index`. */
function dollarsEscaper(state: unknown, parent: PMNode, index: number): (s: string) => string {
  const plan = dollarPlan(parent);
  if (!plan) return (s) => s;
  const { options } = state as SerializerInternals;
  if (plan.differs && options.dollars) options.dollars.opener = true;
  const needed = options.dollars?.display ? plan.display : plan.inline;
  let next = plan.starts[index] ?? 0;
  return (s) => s.replace(/\$/g, () => (needed.has(next++) ? "\\$" : "$"));
}

/** Which typed dollar signs in a textblock (counted in order) need a backslash. */
function dollarPlan(parent: PMNode): DollarPlan | null {
  const known = plans.get(parent);
  if (known !== undefined) return known;
  const starts: number[] = [];
  const kids: PMNode[] = [];
  let count = 0;
  parent.forEach((child) => {
    starts.push(count);
    const text = child.text ?? "";
    if (!child.isText || schema.marks.code.isInSet(child.marks) || !text.includes("$")) {
      kids.push(child);
      return;
    }
    count += text.split("$").length - 1;
    kids.push(schema.text(text.replaceAll(TYPED, "x").replaceAll("$", TYPED), child.marks));
  });
  let plan: DollarPlan | null = null;
  if (count > 0) {
    // Written with each typed `$` as a stand-in, the way the line is written.
    const block =
      parent.type === schema.nodes.heading
        ? parent.copy(Fragment.from(kids))
        : schema.nodes.paragraph.create(null, kids);
    const written = markdownSerializer.serialize(schema.topNodeType.create(null, block));
    const all = new Set(Array.from({ length: count }, (_, n) => n));
    const found = written.split(TYPED).length - 1 === count;
    const inline = found ? dollarsToEscape(written, false) : all;
    const display = found ? dollarsToEscape(written, true) : all;
    const differs = [...display].some((n) => !inline.has(n));
    plan = { starts, inline, display, differs };
  }
  plans.set(parent, plan);
  return plan;
}

/**
 * Runs the inline math rule (and the display-math line start) over `written`,
 * where `TYPED` stands for a typed `$`, and returns the ordinals of the typed
 * ones to escape. Escaping one can let an earlier `$` find a closer.
 */
function dollarsToEscape(written: string, display: boolean): Set<number> {
  const at: number[] = [];
  for (let i = written.indexOf(TYPED); i >= 0; i = written.indexOf(TYPED, i + 1)) at.push(i);
  const escaped = new Set<number>();
  const dollar = (i: number) => written[i] === "$" || (written[i] === TYPED && !escaped.has(i));
  // Walked once, left to right: whether the line so far is blank, and if it
  // is the first.
  let first = true;
  let blank = true;
  let pos = 0;
  for (const i of at) {
    for (; pos < i; pos++) {
      if (written[pos] === "\n") [first, blank] = [false, true];
      else if (/\S/.test(written[pos] as string)) blank = false;
    }
    if (blank && dollar(i + 1) && (!first || display)) escaped.add(i);
  }
  // Looks for the `$` that closes the one at `i`, going on from `from`, a point
  // an earlier look reached. Returns that `$` (or -1) and the `$` the look
  // stopped at: only escaping that one can change the answer (-1: nothing can).
  const closer = (i: number, from: number): [end: number, stop: number] => {
    const open = written[i + 1];
    if (open === undefined || open === " " || open === "\n") return [-1, -1];
    if (dollar(i + 1)) return [-1, i + 1];
    for (let j = from; j < written.length; j++) {
      if (written[j] === "\\") j++;
      else if (dollar(j)) return [written[j - 1] === " " ? -1 : j, j];
    }
    return [-1, -1];
  };
  // `$`s that opened nothing, newest last, with where each look stopped. Each
  // stopped at or before the next one, so escaping a `$` can only let the
  // newest reach further, and its look goes on from where it stopped. That
  // keeps a long line linear.
  const failed: [at: number, stop: number][] = [];
  let from = 0;
  for (let i = 0; i < written.length; i++) {
    if (written[i] === "\\") i++;
    else if (dollar(i)) {
      const [end, stop] = closer(i, Math.max(from, i + 1));
      from = 0;
      const typed = [i, end].filter((p) => written[p] === TYPED);
      if (end < 0) {
        failed.push([i, stop]);
        if (stop > i) i = stop - 1;
      } else if (typed.length === 0) {
        failed.length = 0;
        i = end;
      } else {
        for (const p of typed) escaped.add(p);
        const newest = failed.at(-1);
        if (newest && escaped.has(newest[1])) {
          failed.pop();
          [i, from] = [newest[0] - 1, newest[1]];
        } else if (dollar(i)) [i, from] = [i - 1, end];
      }
    }
  }
  return new Set(at.flatMap((p, n) => (escaped.has(p) ? [n] : [])));
}

/**
 * Writes a doc. A typed `$` that starts a block's first line, before another
 * `$`, is escaped only when the note has a line that could close display math
 * (one ending `$$`), so `$$x$` with no such line keeps its spelling.
 */
export function writeMarkdown(doc: PMNode): string {
  const dollars: Dollars = { display: false, opener: false };
  const md = markdownSerializer.serialize(doc, { dollars } as object);
  if (!dollars.opener || !/\$\$[^\S\n]*$/m.test(md)) return md;
  return markdownSerializer.serialize(doc, { dollars: { display: true, opener: false } } as object);
}

/**
 * Markdown round-trip extensions for the notes editor. Project decision: rather
 * than add a markdown-parsing dependency, we extend prosemirror-markdown's
 * existing markdown-it instance in place. CommonMark drops `~~strike~~` and has
 * no `==highlight==`, so we register both as delimiter rules that mirror
 * markdown-it 14.x's own strikethrough implementation, plus the matching parser
 * token map and serializer marks. This keeps GFM-style inline emphasis (used by many markdown editors) from
 * being flattened on save (import -> edit -> export must survive).
 */

// The rule and state shapes markdown-it's own types give the shared instance.
type InlineRule = Parameters<typeof tokenizer.inline.ruler.push>[1];
type InlineState = Parameters<InlineRule>[0];
type Delimiter = InlineState["delimiters"][number];
type PostRule = Parameters<typeof tokenizer.inline.ruler2.push>[1];
type BlockRule = Parameters<typeof tokenizer.block.ruler.push>[1];
type BlockState = Parameters<BlockRule>[0];

const DOLLAR = 0x24;
const PERCENT = 0x25;
const BACKSLASH = 0x5c;

/** GFM task-list marker at the start of a list item's text. */
const TASK_MARKER = /^\[([ xX])\]\s+/;

/**
 * A `~~`/`==`-style paired-delimiter inline rule, byte-for-byte the shape of
 * markdown-it's strikethrough rule (it splits the run into text tokens, lets
 * markdown-it's balance_pairs match them, then rewrites the matched pair into
 * `<tag>_open`/`<tag>_close`). `tag` is the markdown-it token tag (also the
 * parser token-map key); `markup` is the literal delimiter.
 */
function makeDelimiterRule(
  marker: number,
  tag: string,
  markup: string,
): { tokenize: InlineRule; postProcess: PostRule } {
  const ch = String.fromCharCode(marker);
  const openType = `${tag}_open`;
  const closeType = `${tag}_close`;

  const tokenize: InlineRule = (state, silent) => {
    const start = state.pos;
    if (silent) return false;
    if (state.src.charCodeAt(start) !== marker) return false;

    const scanned = state.scanDelims(state.pos, true);
    let len = scanned.length;
    if (len < 2) return false;

    let token: Token;
    if (len % 2) {
      token = state.push("text", "", 0);
      token.content = ch;
      len--;
    }
    for (let i = 0; i < len; i += 2) {
      token = state.push("text", "", 0);
      token.content = ch + ch;
      state.delimiters.push({
        marker,
        length: 0, // disable the emphasis-only "rule of 3" length checks
        token: state.tokens.length - 1,
        end: -1,
        open: scanned.can_open,
        close: scanned.can_close,
      });
    }
    state.pos += scanned.length;
    return true;
  };

  const processDelimiters = (state: InlineState, delimiters: Delimiter[]) => {
    const loneMarkers: number[] = [];
    for (let i = 0; i < delimiters.length; i++) {
      const startDelim = delimiters[i];
      if (!startDelim || startDelim.marker !== marker || startDelim.end === -1) continue;
      const endDelim = delimiters[startDelim.end];
      if (!endDelim) continue;

      const open = state.tokens[startDelim.token];
      if (open) {
        open.type = openType;
        open.tag = tag;
        open.nesting = 1;
        open.markup = markup;
        open.content = "";
      }
      const close = state.tokens[endDelim.token];
      if (close) {
        close.type = closeType;
        close.tag = tag;
        close.nesting = -1;
        close.markup = markup;
        close.content = "";
      }
      const before = state.tokens[endDelim.token - 1];
      if (before && before.type === "text" && before.content === ch) {
        loneMarkers.push(endDelim.token - 1);
      }
    }
    // An odd-length run leaves a lone marker; move it past the close tags.
    while (loneMarkers.length) {
      const i = loneMarkers.pop() as number;
      let j = i + 1;
      while (j < state.tokens.length && state.tokens[j]?.type === closeType) j++;
      j--;
      if (i !== j) {
        const t = state.tokens[j] as Token;
        state.tokens[j] = state.tokens[i] as Token;
        state.tokens[i] = t;
      }
    }
  };

  // markdown-it ignores what a post-processing rule returns; its types ask for one.
  const postProcess: PostRule = (state) => {
    processDelimiters(state, state.delimiters);
    for (const meta of state.tokens_meta) {
      if (meta?.delimiters) processDelimiters(state, meta.delimiters);
    }
    return true;
  };

  return { tokenize, postProcess };
}

// Extend the shared markdown-it instance once, at module load. A sentinel guards
// against double-registration (markdown-it's ruler throws on a duplicate name),
// which would otherwise bite on HMR / test module re-import.
const md = tokenizer;

if (!md.__mvExtended) {
  const strike = makeDelimiterRule(0x7e /* ~ */, "s", "~~");
  md.inline.ruler.after("emphasis", "strikethrough", strike.tokenize);
  md.inline.ruler2.after("emphasis", "strikethrough", strike.postProcess);

  const highlight = makeDelimiterRule(0x3d /* = */, "mark", "==");
  md.inline.ruler.after("strikethrough", "highlight", highlight.tokenize);
  md.inline.ruler2.after("strikethrough", "highlight", highlight.postProcess);

  // Task lists: after inline parsing, detect a `[ ]`/`[x]` at the start of a
  // list item, record it on the list_item_open token, and strip the marker text.
  md.core.ruler.after("inline", "mv_task_lists", (state) => {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i++) {
      const inline = tokens[i];
      const itemOpen = tokens[i - 2];
      if (
        !inline ||
        inline.type !== "inline" ||
        tokens[i - 1]?.type !== "paragraph_open" ||
        itemOpen?.type !== "list_item_open"
      ) {
        continue;
      }
      const m = TASK_MARKER.exec(inline.content);
      if (!m) continue;
      itemOpen.attrSet("data-checked", m[1] === " " ? "false" : "true");
      inline.content = inline.content.slice(m[0].length);
      const first = inline.children?.[0];
      if (first && first.type === "text") first.content = first.content.replace(TASK_MARKER, "");
    }
  });

  // Inline math `$…$` — an atom so the TeX is never markdown-parsed. Requires a
  // non-space just inside each `$` and ignores `$$` (that's display math).
  const mathInline: InlineRule = (state, silent) => {
    const src = state.src;
    const pos = state.pos;
    if (src.charCodeAt(pos) !== DOLLAR || src.charCodeAt(pos + 1) === DOLLAR) return false;
    const start = pos + 1;
    const open = src.charCodeAt(start);
    if (Number.isNaN(open) || open === 0x20 || open === 0x0a) return false;
    let end = -1;
    for (let i = start; i < src.length; i++) {
      const c = src.charCodeAt(i);
      if (c === BACKSLASH) {
        i++;
        continue;
      }
      if (c === DOLLAR) {
        end = i;
        break;
      }
    }
    if (end === -1 || src.charCodeAt(end - 1) === 0x20) return false;
    const content = src.slice(start, end);
    if (content.length === 0) return false;
    if (!silent) {
      const token = state.push("math_inline", "math", 0);
      token.content = content;
      token.markup = "$";
    }
    state.pos = end + 1;
    return true;
  };
  md.inline.ruler.after("escape", "math_inline", mathInline);

  /**
   * Whether a non-blank `line` less indented than its list item ends the item:
   * it does after a blank line or when it starts a block (the next item, say),
   * and is otherwise a lazy continuation, as a paragraph's would be.
   */
  const endsItem = (state: BlockState, line: number, endLine: number, afterBlank: boolean) =>
    afterBlank ||
    md.block.ruler.getRules("paragraph").some((rule) => rule(state, line, endLine, true));

  // Display math `$$ … $$` — a block atom. Handles both a single line
  // (`$$ x $$`) and a fenced block whose closing line is exactly `$$`, ended
  // early by the end of its list item.
  const mathBlock: BlockRule = (state, startLine, endLine, silent) => {
    const bm = state.bMarks[startLine];
    const ts = state.tShift[startLine];
    const lineMax = state.eMarks[startLine];
    if (bm === undefined || ts === undefined || lineMax === undefined) return false;
    const begin = bm + ts;
    if (begin + 2 > lineMax) return false;
    if (state.src.slice(begin, begin + 2) !== "$$") return false;
    if (silent) return true;

    const firstAfter = state.src.slice(begin + 2, lineMax).trim();
    // A `$$` line can sit less indented than its container (right after a
    // list) or more (an indented opener); a line less indented than both can
    // end the container (the next list item, say), and so the formula.
    const endIndent = Math.min(state.sCount[startLine] ?? 0, state.blkIndent);
    let content: string;
    let nextLine: number;
    if (firstAfter.length >= 2 && firstAfter.endsWith("$$")) {
      content = firstAfter.slice(0, -2).trim();
      nextLine = startLine + 1;
    } else {
      let line = startLine;
      let found = false;
      let afterBlank = false;
      while (line < endLine - 1) {
        line++;
        const lb = state.bMarks[line];
        const lt = state.tShift[line];
        const e = state.eMarks[line];
        if (lb !== undefined && lt !== undefined && e !== undefined) {
          if (state.src.slice(lb + lt, e).trim() === "$$") {
            found = true;
            break;
          }
          // A line that only lost its quote's `>` (indent -1) continues it,
          // and a closing `$$` less indented still closes it, so it does not
          // open a formula of its own that pairs with the next one.
          const lsc = state.sCount[line];
          const blank = lb + lt >= e;
          if (!blank && lsc !== undefined && lsc >= 0 && lsc < endIndent) {
            if (endsItem(state, line, endLine, afterBlank)) break;
          }
          afterBlank = blank;
        }
      }
      if (!found) return false;
      // Without the container's indent, which a save writes again. Text on
      // the opening line is part of the formula.
      const rest = state.getLines(startLine + 1, line, state.blkIndent, false).replace(/\n$/, "");
      content = firstAfter && rest ? `${firstAfter}\n${rest}` : firstAfter || rest;
      nextLine = line + 1;
    }
    state.line = nextLine;
    const token = state.push("math_block", "math", 0);
    token.block = true;
    token.content = content;
    token.markup = "$$";
    token.map = [startLine, nextLine];
    return true;
  };
  md.block.ruler.after("fence", "math_block", mathBlock, {
    alt: ["paragraph", "blockquote", "list"],
  });

  // Footnote reference `[^label]` — inline atom. Registered before `link` so it
  // wins over `[` link parsing. Labels carry no spaces/newlines.
  const footnoteRef: InlineRule = (state, silent) => {
    const src = state.src;
    const pos = state.pos;
    if (src.charCodeAt(pos) !== 0x5b /* [ */ || src.charCodeAt(pos + 1) !== 0x5e /* ^ */) {
      return false;
    }
    let end = -1;
    for (let i = pos + 2; i < src.length; i++) {
      const c = src.charCodeAt(i);
      if (c === 0x5d /* ] */) {
        end = i;
        break;
      }
      if (c === 0x0a || c === 0x20 || c === 0x5b) return false;
    }
    if (end === -1 || end === pos + 2) return false;
    if (!silent) {
      const token = state.push("footnote_ref", "footnote", 0);
      token.content = src.slice(pos + 2, end);
      token.markup = "[^]";
    }
    state.pos = end + 1;
    return true;
  };
  md.inline.ruler.before("link", "footnote_ref", footnoteRef);

  // Footnote definition `[^label]: …` — a block atom storing the raw markdown
  // (the marker line plus contiguous indented continuation lines) verbatim, so
  // it round-trips losslessly. Stops at the first blank or unindented line,
  // or one that ends its list item.
  const footnoteDef: BlockRule = (state, startLine, endLine, silent) => {
    const bm = state.bMarks[startLine];
    const ts = state.tShift[startLine];
    const em = state.eMarks[startLine];
    if (bm === undefined || ts === undefined || em === undefined) return false;
    if (!/^\[\^[^\]\s]+\]:/.test(state.src.slice(bm + ts, em))) return false;
    if (silent) return true;

    let line = startLine + 1;
    while (line < endLine) {
      const lbm = state.bMarks[line];
      const lts = state.tShift[line];
      const lem = state.eMarks[line];
      if (lbm === undefined || lts === undefined || lem === undefined) break;
      if (lbm + lts >= lem) break; // blank line ends the definition
      if (lts === 0) break; // unindented line ends the definition
      // So does a line less indented than its list item that ends the item,
      // but not one that only lost its quote's `>` (indent -1).
      const lsc = state.sCount[line];
      if (lsc !== undefined && lsc >= 0 && lsc < state.blkIndent) {
        if (endsItem(state, line, endLine, false)) break;
      }
      line++;
    }
    // Without the list marker and indent, which a save writes again.
    const raw = state.getLines(startLine, line, state.blkIndent, false).replace(/\n+$/, "");
    const id = /^\[\^([^\]\s]+)\]:/.exec(raw)?.[1] ?? "";
    state.line = line;
    const token = state.push("footnote_def", "footnote", 0);
    token.block = true;
    token.content = JSON.stringify({ id, raw });
    token.markup = "[^]:";
    token.map = [startLine, line];
    return true;
  };
  md.block.ruler.before("reference", "footnote_def", footnoteDef, { alt: ["paragraph"] });

  // Wikilinks `[[…]]` and embeds `![[…]]` — inert inline atoms. Registered before
  // `link` (and so `image`) so `[[` and `![[` win over `[`/`![` syntax: `[[x]](y)`
  // is a wikilink then `(y)`, as wikilink editors read it. The raw inner text (incl.
  // any `|alias`) is stored and re-emitted verbatim.
  const wikiLink: InlineRule = (state, silent) => {
    const src = state.src;
    const pos = state.pos;
    let inner = pos;
    let embed = false;
    if (
      src.charCodeAt(pos) === 0x21 /* ! */ &&
      src.charCodeAt(pos + 1) === 0x5b &&
      src.charCodeAt(pos + 2) === 0x5b
    ) {
      embed = true;
      inner = pos + 1;
    } else if (!(src.charCodeAt(pos) === 0x5b && src.charCodeAt(pos + 1) === 0x5b)) {
      return false;
    }
    const contentStart = inner + 2;
    const end = wikilinkEnd(src, contentStart, src.length);
    if (end === -1) return false;
    if (!silent) {
      const token = state.push(embed ? "embed" : "wikilink", "", 0);
      token.content = src.slice(contentStart, end);
      token.markup = embed ? "![[]]" : "[[]]";
    }
    state.pos = end + 2;
    return true;
  };
  md.inline.ruler.before("link", "mv_wikilink", wikiLink);

  // `!` right before a footnote ref is text, so `![^1](u)` is `!`, the ref and
  // `(u)` rather than an image with alt `^1`; as with `[[x]](y)`, brackets
  // after these atoms never make a link, and a save needs no escapes for them.
  const bangBeforeFootnote: InlineRule = (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x21 /* ! */) return false;
    const next = state.pos + 1;
    if (state.src.charCodeAt(next) !== 0x5b || state.src.charCodeAt(next + 1) !== 0x5e) {
      return false;
    }
    const at = state.pos;
    state.pos = next;
    const isRef = footnoteRef(state, true);
    state.pos = at;
    if (!isRef) return false;
    if (!silent) state.pending += "!";
    state.pos = next;
    return true;
  };
  md.inline.ruler.before("image", "mv_bang_footnote", bangBeforeFootnote);

  // Callouts: a `> [!type]<fold> <title>` blockquote becomes a callout. After
  // inline parsing, rewrite matching blockquote_open/close tokens (a stack tracks
  // nesting), recording type/fold/title and dropping the marker line. The body
  // stays ordinary markdown. Unknown types still match (rendered neutral).
  md.core.ruler.after("inline", "mv_callouts", (state) => {
    const tokens = state.tokens;
    const out: Token[] = [];
    const isCallout: boolean[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      if (tok.type === "blockquote_open") {
        const pOpen = tokens[i + 1];
        const inl = tokens[i + 2];
        const pClose = tokens[i + 3];
        const firstLine = inl?.content.split("\n", 1)[0] ?? "";
        const m =
          pOpen?.type === "paragraph_open" &&
          inl?.type === "inline" &&
          pClose?.type === "paragraph_close"
            ? /^\[!([A-Za-z][\w-]*)\]([+-]?)[ \t]*(.*)$/.exec(firstLine)
            : null;
        if (m && inl && pOpen && pClose) {
          tok.type = "callout_open";
          tok.tag = "div";
          tok.attrSet("data-type", (m[1] ?? "").toLowerCase());
          tok.attrSet("data-fold", m[2] ?? "");
          tok.attrSet("data-title", m[3] ?? "");
          out.push(tok);
          isCallout.push(true);
          const nl = inl.content.indexOf("\n");
          if (nl === -1) {
            i += 3; // marker-only paragraph: drop it
          } else {
            // body shares the marker's paragraph: strip the marker line
            inl.content = inl.content.slice(nl + 1);
            if (inl.children) {
              const sb = inl.children.findIndex(
                (c) => c.type === "softbreak" || c.type === "hardbreak",
              );
              if (sb >= 0) inl.children = inl.children.slice(sb + 1);
            }
            out.push(pOpen, inl, pClose);
            i += 3;
          }
          continue;
        }
        isCallout.push(false);
        out.push(tok);
        continue;
      }
      if (tok.type === "blockquote_close") {
        if (isCallout.pop()) {
          tok.type = "callout_close";
          tok.tag = "div";
        }
        out.push(tok);
        continue;
      }
      out.push(tok);
    }
    state.tokens = out;
  });

  // Tables and HTML blocks: markdown-it can recognise both (its `table` rule is
  // off in the commonmark preset; `html_block` is gated on the `html` option).
  // A table keeps markdown-it's tokens, which become editable cells, and its
  // exact source on the opening token so an untouched table saves unchanged.
  // An HTML block is not modelled: run markdown-it's rule to find where it
  // ends, throw its tokens away, and keep its exact source as one atom.
  // markdown-it keeps each rule by name on a field its types leave out.
  const blockRuler = md.block.ruler as unknown as {
    __rules__: Array<{ name: string; fn: BlockRule }>;
  };
  const builtin = (name: string): BlockRule => {
    const rule = blockRuler.__rules__.find((r) => r.name === name);
    if (!rule) throw new Error(`markdown-it has no "${name}" block rule`);
    return rule.fn;
  };
  /** The source of lines [start, end), minus any list/blockquote indent. */
  const sourceOf = (state: BlockState, start: number, end: number) =>
    state.getLines(start, end, state.blkIndent, false).replace(/\n+$/, "");

  const gfmTable = builtin("table");
  const table: BlockRule = (state, startLine, endLine, silent) => {
    const before = state.tokens.length;
    if (!gfmTable(state, startLine, endLine, silent)) return false;
    if (silent) return true;
    const open = state.tokens[before];
    if (open) open.meta = { raw: sourceOf(state, startLine, state.line) };
    widenToSurplusCells(state, before);
    return true;
  };
  md.block.ruler.before("table", "mv_table", table, { alt: ["paragraph", "reference"] });

  const htmlBlock = builtin("html_block");
  const rawHtml: BlockRule = (state, startLine, endLine, silent) => {
    const before = state.tokens.length;
    const html = state.md.options.html;
    state.md.options.html = true; // only for this rule; inline HTML stays text
    let found: boolean;
    try {
      found = htmlBlock(state, startLine, endLine, silent);
    } finally {
      state.md.options.html = html;
    }
    if (!found) return false;
    if (silent) return true;
    state.tokens.splice(before);
    const token = state.push("raw_block", "pre", 0);
    token.block = true;
    token.content = sourceOf(state, startLine, state.line);
    token.markup = "html";
    token.map = [startLine, state.line];
    return true;
  };
  md.block.ruler.before("html_block", "mv_html_block", rawHtml, {
    alt: ["paragraph", "reference", "blockquote"],
  });

  // A multi-line `%%` comment: from a line starting `%%` (with no closing `%%`
  // on it) to the first line ending `%%`. A one-line `%% … %%` is left to the
  // inline rule below. An unclosed `%%` is ordinary text.
  const commentBlock: BlockRule = (state, startLine, endLine, silent) => {
    const bm = state.bMarks[startLine];
    const ts = state.tShift[startLine];
    const em = state.eMarks[startLine];
    const sc = state.sCount[startLine];
    if (bm === undefined || ts === undefined || em === undefined || sc === undefined) return false;
    if (sc - state.blkIndent >= 4) return false;
    const first = state.src.slice(bm + ts, em);
    if (!first.startsWith("%%") || first.includes("%%", 2)) return false;
    let line = startLine;
    let found = false;
    while (++line < endLine) {
      const lb = state.bMarks[line];
      const lt = state.tShift[line];
      const le = state.eMarks[line];
      if (lb === undefined || lt === undefined || le === undefined) break;
      // A non-blank line less indented than this block's container (a list
      // item, say) ends the container, so the comment is not a block here.
      const lsc = state.sCount[line];
      if (lb + lt < le && lsc !== undefined && lsc < state.blkIndent) break;
      if (
        state.src
          .slice(lb + lt, le)
          .trimEnd()
          .endsWith("%%")
      ) {
        found = true;
        break;
      }
    }
    if (!found) return false;
    if (silent) return true;
    state.line = line + 1;
    const token = state.push("raw_block", "pre", 0);
    token.block = true;
    token.content = sourceOf(state, startLine, state.line);
    token.markup = "comment";
    token.map = [startLine, state.line];
    return true;
  };
  md.block.ruler.after("fence", "mv_comment_block", commentBlock, {
    alt: ["paragraph", "blockquote", "list"],
  });

  // An inline `%%comment%%` — an atom, so its text is never parsed or escaped.
  const commentInline: InlineRule = (state, silent) => {
    const src = state.src;
    const pos = state.pos;
    if (src.charCodeAt(pos) !== PERCENT || src.charCodeAt(pos + 1) !== PERCENT) return false;
    const end = src.indexOf("%%", pos + 2);
    if (end === -1) return false;
    if (!silent) {
      const token = state.push("comment_inline", "", 0);
      token.content = src.slice(pos, end + 2);
    }
    state.pos = end + 2;
    return true;
  };
  md.inline.ruler.after("escape", "mv_comment_inline", commentInline);

  // Entities: markdown-it reads `&lt;` as a `text_special` token holding `<`,
  // and its last core rule (`text_join`) folds that into plain text. Catch it
  // first, so it becomes an entity node that keeps its spelling. Code spans and
  // fences never produce these tokens, so their text stays literal.
  md.core.ruler.before("text_join", "mv_entities", (state) => {
    for (const tok of state.tokens) {
      for (const child of tok.children ?? []) {
        if (child.type === "text_special" && child.info === "entity") child.type = "entity";
      }
    }
  });

  md.__mvExtended = true;
}

/// Whether the child of `parent` at `index` starts a line in the file:
/// nothing but spaces before it, back to a hard break or the block's start
/// (unless a task item's `[ ] ` comes first).
function startsLine(parent: PMNode, index: number): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const before = parent.child(i);
    if (before.type === schema.nodes.hard_break) return true;
    if (!before.isText || before.text?.trim()) return false;
  }
  return parent !== taskFirstBlock;
}

/// Whether `parent`'s child at `index` ends its block: nothing but spaces
/// after it. (Before a hard break its line ends in the break's `\`.)
function endsBlock(parent: PMNode, index: number): boolean {
  for (let i = index + 1; i < parent.childCount; i++) {
    const after = parent.child(i);
    if (!after.isText || after.text?.trim()) return false;
  }
  return true;
}

/** Parse the JSON payload a footnote_def token carries; tolerant of corruption. */
function parseFootnoteDef(raw: string): { id: string; raw: string } {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.id === "string" && typeof parsed.raw === "string") return parsed;
  } catch {
    // fall through
  }
  return { id: "", raw: "" };
}

/** Inline tokens as the plain text they read as (markdown-it's alt rendering). */
function inlineText(tokens: Token[]): string {
  return tokens
    .map((t) =>
      t.type === "image" ? inlineText(t.children ?? []) : t.type === "softbreak" ? "\n" : t.content,
    )
    .join("");
}

/**
 * A table row's cells as markdown-it's table rule splits them: on each `|`
 * not straight after a `\`, the `\` of an escaped one dropped, and the empty
 * ends outside the outer pipes left off.
 */
function rowCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch !== "|") cell += ch;
    else if (line[i - 1] === "\\") cell = `${cell.slice(0, -1)}|`;
    else {
      cells.push(cell);
      cell = "";
    }
  }
  cells.push(cell);
  if (cells[0] === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1] === "") cells.pop();
  return cells;
}

/** A table is widened only while that adds at most this many cells in all,
 *  surplus and empty ones together: markdown-it caps the empty cells it adds
 *  to short rows at the same number. A table past it is left as parsed. */
const MAX_WIDENED_CELLS = 0x10000;

/** A row's cells past the header's width, less the blank ones closing it:
 *  `| 1 | 2 ||` holds nothing past two columns. */
function surplusCells(line: string, columns: number): string[] {
  const surplus = rowCells(line).slice(columns);
  while (surplus.length > 0 && !surplus[surplus.length - 1]?.trim()) surplus.pop();
  return surplus;
}

/**
 * Widen the table whose tokens start at `from` to its widest row. markdown-it
 * drops a body row's cells past the header's width, so an edit, which writes
 * the table from its cells, would lose their text. Each row gets its surplus
 * cells back and the shorter rows, the header too, empty ones to match.
 */
function widenToSurplusCells(state: BlockState, from: number): void {
  const tokens = state.tokens;
  const rows: Array<{ close: number; surplus: string[] }> = [];
  let columns = 0;
  for (let i = from; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.type === "th_open") columns++;
    if (tok?.type === "tr_open" && tok.map) {
      const at = tok.map[0];
      const start = (state.bMarks[at] ?? 0) + (state.tShift[at] ?? 0);
      const line = state.src.slice(start, state.eMarks[at]).trim();
      rows.push({ close: -1, surplus: rows.length === 0 ? [] : surplusCells(line, columns) });
    }
    const row = rows[rows.length - 1];
    if (tok?.type === "tr_close" && row) row.close = i;
  }
  let extra = 0;
  for (const row of rows) extra = Math.max(extra, row.surplus.length);
  if (extra === 0 || extra * rows.length > MAX_WIDENED_CELLS) return;
  // Last row first, so the indices still to come hold.
  for (let r = rows.length - 1; r >= 0; r--) {
    const { close, surplus } = rows[r] ?? { close: -1, surplus: [] };
    // The row's last cell closes just before the row does: copy its tag and level.
    const last = tokens[close - 1];
    if (!last) continue;
    const cells: Token[] = [];
    for (let k = 0; k < extra; k++) {
      const cellOpen = new state.Token(`${last.tag}_open`, last.tag, 1);
      const inline = new state.Token("inline", "", 0);
      inline.content = surplus[k]?.trim() ?? "";
      inline.children = [];
      const cellClose = new state.Token(`${last.tag}_close`, last.tag, -1);
      cellOpen.level = cellClose.level = last.level;
      inline.level = last.level + 1;
      cellOpen.block = inline.block = cellClose.block = true;
      cells.push(cellOpen, inline, cellClose);
    }
    tokens.splice(close, 0, ...cells);
  }
}

/** A th/td token's alignment, from the style markdown-it gives it. */
function cellAlign(tok: Token): string | null {
  return /text-align:\s*(left|center|right)/.exec(tok.attrGet("style") ?? "")?.[1] ?? null;
}

/**
 * What a table's cells are, as one comparable string. A table parsed from
 * markdown is stamped with this (see `stampTableSources`); while it still
 * matches, nothing in the table was edited and its source can be written back
 * unchanged.
 */
export function tableSource(table: PMNode): string {
  return JSON.stringify(table.content.toJSON());
}

/** Whether `table` was read from markdown and nothing in it has changed since,
 *  so its source still says what it holds. */
export function tableUntouched(table: PMNode): boolean {
  return Boolean(table.attrs.raw) && table.attrs.source === tableSource(table);
}

/** `node` with every table in it stamped with its `tableSource`. */
export function stampTableSources(node: PMNode): PMNode {
  if (node.type === schema.nodes.table) {
    return node.attrs.raw
      ? node.type.create({ ...node.attrs, source: tableSource(node) }, node.content, node.marks)
      : node;
  }
  if (node.isTextblock || node.childCount === 0) return node;
  const children: PMNode[] = [];
  let changed = false;
  node.forEach((child) => {
    const next = stampTableSources(child);
    changed ||= next !== child;
    children.push(next);
  });
  return changed ? node.copy(Fragment.from(children)) : node;
}

/** A GFM delimiter cell for `align`. */
function delimiter(align: unknown): string {
  if (align === "left") return ":---";
  if (align === "center") return ":---:";
  if (align === "right") return "---:";
  return "---";
}

/**
 * One cell's inline content as markdown on a single line. A pipe is escaped
 * everywhere, code spans included, because GFM splits cells before it reads
 * any inline syntax; a line break has no way to stay inside a cell, so it
 * becomes a space.
 */
function cellMarkdown(cell: PMNode): string {
  const inline: PMNode[] = [];
  cell.content.forEach((child) => {
    const tex = child.type === schema.nodes.math_inline ? (child.attrs.tex as string) : null;
    inline.push(
      tex === null ? child : child.type.create({ tex: oneLineTex(tex) }, null, child.marks),
    );
  });
  const doc = schema.topNodeType.create(null, schema.nodes.paragraph.create(null, inline));
  return markdownSerializer
    .serialize(doc, { cell: true } as object)
    .replace(/\\\n/g, " ")
    .replace(/\n/g, " ")
    .replace(/\|/g, "\\|")
    .trim();
}

/**
 * A table as GFM markdown, written from its cells. Laid out through the table
 * module's map, so a merged cell (only a paste can make one; markdown has no
 * spans) keeps its text in its top-left slot, the slots it covers are left
 * empty, and every other cell stays in the column it is shown in.
 */
function tableMarkdown(table: PMNode): string {
  const map = TableMap.get(table);
  const written = new Set<number>();
  const rows: string[][] = [];
  for (let row = 0; row < map.height; row++) {
    const cells: string[] = [];
    for (let col = 0; col < map.width; col++) {
      const at = map.map[row * map.width + col];
      const cell = at === undefined || written.has(at) ? null : table.nodeAt(at);
      if (at !== undefined) written.add(at);
      cells.push(cell ? cellMarkdown(cell) : "");
    }
    rows.push(cells);
  }
  const width = Math.max(1, map.width);
  const align = (col: number) => table.nodeAt(map.map[col] ?? -1)?.attrs.align;
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => cells[i] ?? "").join(" | ")} |`;
  const [head = [], ...body] = rows;
  return [
    line(head),
    line(Array.from({ length: width }, (_, i) => delimiter(align(i)))),
    ...body.map(line),
  ].join("\n");
}

/** markdown-it's own tight-list test (not exported); needed for list getAttrs. */
function listIsTight(tokens: Token[], i: number): boolean {
  while (++i < tokens.length) {
    if (tokens[i]?.type !== "list_item_open") return tokens[i]?.hidden ?? false;
  }
  return false;
}

function parseChecked(raw: string | null): boolean | null {
  if (raw === "true") return true;
  if (raw === "false") return false;
  return null;
}

/** Parser token map: the default plus our two marks, the task-item `checked`
 *  attr, and the preserved bullet marker. */
export const markdownTokens: { [token: string]: ParseSpec } = {
  ...defaultMarkdownParser.tokens,
  // The default read alt from the first child token only, which cut it at the
  // first entity or mark (`a &amp; b` saved as `a `). Keep the source as
  // written, and read `alt` from every child.
  image: {
    node: "image",
    getAttrs: (tok) => ({
      src: tok.attrGet("src"),
      title: tok.attrGet("title") || null,
      alt: inlineText(tok.children ?? []) || null,
      source: tok.content,
    }),
  },
  s: { mark: "strikethrough" },
  mark: { mark: "highlight" },
  math_inline: { node: "math_inline", getAttrs: (tok) => ({ tex: tok.content }) },
  math_block: { node: "math_block", getAttrs: (tok) => ({ tex: tok.content }) },
  footnote_ref: { node: "footnote_ref", getAttrs: (tok) => ({ id: tok.content }) },
  footnote_def: {
    node: "footnote_def",
    getAttrs: (tok) => parseFootnoteDef(tok.content),
  },
  wikilink: { node: "wikilink", getAttrs: (tok) => ({ inner: tok.content }) },
  embed: { node: "embed", getAttrs: (tok) => ({ inner: tok.content }) },
  entity: {
    node: "entity",
    getAttrs: (tok) => ({ raw: tok.markup, char: tok.content }),
  },
  table: {
    block: "table",
    getAttrs: (tok) => {
      const meta = tok.meta as { raw?: unknown } | null;
      return { raw: typeof meta?.raw === "string" ? meta.raw : "" };
    },
  },
  thead: { ignore: true },
  tbody: { ignore: true },
  tr: { block: "table_row" },
  th: { block: "table_header", getAttrs: (tok) => ({ align: cellAlign(tok) }) },
  td: { block: "table_cell", getAttrs: (tok) => ({ align: cellAlign(tok) }) },
  raw_block: {
    node: "raw_block",
    getAttrs: (tok) => ({ raw: tok.content, kind: tok.markup }),
  },
  comment_inline: {
    node: "comment_inline",
    getAttrs: (tok) => ({ raw: tok.content }),
  },
  callout: {
    block: "callout",
    getAttrs: (tok) => {
      const fold = tok.attrGet("data-fold");
      const title = tok.attrGet("data-title");
      return {
        kind: tok.attrGet("data-type") || "note",
        fold: fold === "+" || fold === "-" ? fold : null,
        title: title && title.length > 0 ? title : null,
      };
    },
  },
  list_item: {
    block: "list_item",
    getAttrs: (tok) => ({ checked: parseChecked(tok.attrGet("data-checked")) }),
  },
  bullet_list: {
    block: "bullet_list",
    getAttrs: (tok, tokens, i) => ({
      tight: listIsTight(tokens, i),
      bullet: tok.markup || null,
    }),
  },
};

// Note: literal `~~`/`==` in body text serialise unescaped and re-parse as marks
// on the next round-trip. This is intentional — in GFM-style markdown `~~x~~` and
// `==x==` are emphasis, not literal text, so we follow that interpretation rather
// than escaping (which would diverge from how portable markdown editors render the
// same file).
/** Serializer: default node handlers, with list_item prefixing the task-list
 *  checkbox when present; default marks plus our two. */
//
// A save writes untouched blocks back as they were (see `splice.ts`); only an
// edited or new block goes through this serializer. Accepted normalisations in
// such a block: a two-space hard break becomes `\`; `_em_`/`__strong__` become
// `*em*`/`**strong**`; setext headings (`===`, `---`) become ATX, and closing
// `#`s are dropped; 4-space nested lists become 2-space; `1)` becomes `1.`;
// indented code and `~~~` fences become backtick fences; `***`/`___` rules
// become `---`; `<me@example.com>` becomes an inline link; a reference link is
// written inline (its definition stays where it was); `a*b` and `~x~` gain
// backslashes; trailing spaces at the end of a paragraph are trimmed. Spaces,
// tabs and line breaks at the start of a paragraph are dropped (four spaces or
// a tab would load it as indented code, and fewer do not load), and so are
// spaces and tabs before a kept line break (two spaces would load as a hard
// break); both are done in `serialise.ts`.
export const markdownSerializer = new MarkdownSerializer(
  {
    ...defaultMarkdownSerializer.nodes,
    text(state, node, parent, index) {
      // A soft line break is kept as "\n" in the text, and a heading is one
      // line: a paragraph made into a heading writes it as a space. A blank
      // line would end the paragraph, and a line break beside a hard break or
      // at the edge of the block would make one: one "\n" per run, none there.
      const escaped = !(state as unknown as { inAutolink?: boolean }).inAutolink;
      const before = index > 0 ? parent.child(index - 1) : null;
      const after = index + 1 < parent.childCount ? parent.child(index + 1) : null;
      let text = oneLineInHeading(parent, node.text ?? "").replace(/\n[ \t]*(?=\n)/g, "");
      if (!before || before.type === schema.nodes.hard_break) text = text.replace(/^[ \t]*\n/, "");
      if (!after || after.type === schema.nodes.hard_break) text = text.replace(/\n[ \t]*$/, "");
      // A literal `!` just before a wikilink would make it an embed, and `esc`
      // leaves `!` alone: it is written `\!` after the rest of the text. A mark
      // between the two already keeps them apart.
      const bang =
        escaped &&
        after?.type === schema.nodes.wikilink &&
        text.endsWith("!") &&
        Mark.sameSet(node.marks, after.marks);
      if (bang) text = text.slice(0, -1);
      const [first = "", ...rest] = text.split("\n");
      // A first line (or one after a hard break) of only `$$` with a line after
      // it would close display math opened earlier: escape it, as a later
      // line's is.
      // At a line start: only whitespace text before it on its line (back to
      // the block start, a hard break or a line break). After a break it
      // starts a line of the file, as a later line does.
      let lineStart = true;
      let afterBreak = false;
      for (let k = index - 1; k >= 0; k--) {
        const sibling = parent.child(k);
        if (sibling.type === schema.nodes.hard_break || /\n[ \t]*$/.test(sibling.text ?? "")) {
          afterBreak = true;
          break;
        }
        if (!sibling.isText || /\S/.test(sibling.text ?? "")) {
          lineStart = false;
          break;
        }
      }
      if (!escaped) {
        state.text(text, false);
        return;
      }
      // A code span's text never comes here: code is the innermost mark, and
      // the serializer writes it raw.
      const dollars = dollarsEscaper(state, parent, index);
      const { atBlockStart, options } = state as unknown as SerializerInternals;
      let head = dollars(state.esc(first, afterBreak || atBlockStart));
      if (afterBreak) head = escapeLineStart(head);
      else if (lineStart && rest.length > 0 && /^\s*\$\$\s*$/.test(head)) {
        head = head.replace(/^(\s*)/, "$1\\");
      } else if (
        atBlockStart &&
        parent.type === schema.nodes.paragraph &&
        parent !== taskFirstBlock &&
        !options.cell &&
        // Anything after it on the line (`x`) stops a lone tag being a block.
        startsHtmlBlock(rest.length > 0 || !after ? head : `${head}x`)
      ) {
        head = head.replace(/^(\s*)/, "$1\\");
      }
      state.text(head, false);
      // Each later line starts a line of the file, whatever came before it in
      // the paragraph, so it is escaped as one (the serializer only does that
      // at the start of a block).
      for (const line of rest)
        state.text(`\n${escapeLineStart(dollars(state.esc(line, true)))}`, false);
      if (bang) state.text("\\!", false);
    },
    list_item(state, node) {
      const checked = node.attrs.checked as boolean | null;
      if (checked !== null) state.write(checked ? "[x] " : "[ ] ");
      const outer = taskFirstBlock;
      taskFirstBlock = checked === null ? null : node.firstChild;
      try {
        state.renderContent(node);
      } finally {
        taskFirstBlock = outer;
      }
    },
    math_inline(state, node, parent) {
      const tex = node.attrs.tex as string;
      state.write(`$${parent.type === schema.nodes.heading ? oneLineTex(tex) : tex}$`);
    },
    math_block(state, node) {
      state.write("$$\n");
      state.text(node.attrs.tex as string, false);
      state.ensureNewLine();
      state.write("$$");
      state.closeBlock(node);
    },
    footnote_ref(state, node) {
      state.write(`[^${node.attrs.id}]`);
    },
    footnote_def(state, node) {
      state.text(node.attrs.raw as string, false);
      state.closeBlock(node);
    },
    wikilink(state, node) {
      state.write(`[[${node.attrs.inner}]]`);
    },
    embed(state, node) {
      state.write(`![[${node.attrs.inner}]]`);
    },
    entity(state, node) {
      state.write(node.attrs.raw as string);
    },
    image(state, node, parent) {
      // As written, unescaped: escaping it again on every save grew it each
      // time. A pasted image has no source, only plain alt text: escape `&`
      // and `<` too, so escaped HTML in it is not written out as tags, and fold
      // a blank line into a space, since one would end the paragraph.
      const alt = (node.attrs.alt as string | null) ?? "";
      const source =
        (node.attrs.source as string | null) ??
        state.esc(
          alt
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/\s*\n\s*\n\s*/g, " "),
        );
      // `text` keeps a container's prefix on a line break inside the alt.
      state.write("![");
      state.text(oneLineInHeading(parent, source), false);
      const title = node.attrs.title as string | null;
      const src = (node.attrs.src as string).replace(/[()]/g, "\\$&");
      state.write(`](${src}${title ? ` "${title.replace(/"/g, '\\"')}"` : ""})`);
    },
    table(state, node) {
      state.text(tableUntouched(node) ? (node.attrs.raw as string) : tableMarkdown(node), false);
      state.closeBlock(node);
    },
    raw_block(state, node) {
      state.text(node.attrs.raw as string, false);
      state.closeBlock(node);
    },
    comment_inline(state, node, parent, index) {
      // `text` (unescaped), not `write`: a comment can span a soft break, and
      // each continuation line needs its container's prefix (`> `, indent).
      // One that has its line to itself, to the end of its block, would load
      // as a `%%` block, so it goes on one line. A loaded note has one only on
      // a lazy line (`> %%a` then `b%%` with no `>`), which a save prefixes.
      // A mark or link around it puts its opener first on the line.
      const raw = node.attrs.raw as string;
      const ownLine =
        node.marks.length === 0 && startsLine(parent, index) && endsBlock(parent, index);
      state.text(ownLine ? oneLine(raw) : oneLineInHeading(parent, raw), false);
    },
    callout(state, node) {
      const fold = (node.attrs.fold as string | null) ?? "";
      const title = node.attrs.title ? ` ${node.attrs.title}` : "";
      state.wrapBlock("> ", null, node, () => {
        state.write(`[!${node.attrs.kind}]${fold}${title}`);
        if (node.childCount > 0) {
          state.ensureNewLine();
          state.renderContent(node);
        }
      });
    },
  },
  {
    ...defaultMarkdownSerializer.marks,
    strikethrough: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
    highlight: { open: "==", close: "==", mixable: true, expelEnclosingWhitespace: true },
  },
);
