import { defaultMarkdownParser, MarkdownParser } from "prosemirror-markdown";
import { Fragment, type Mark, type Node, type NodeType, Slice } from "prosemirror-model";
// Importing markdown-extensions extends the shared markdown-it instance in place
// (strikethrough/highlight rules) and gives us the matching token map + serializer.
import {
  markdownSerializer,
  markdownTokens,
  stampTableSources,
  writeMarkdown,
} from "./markdown-extensions";
import { schema } from "./schema";

// The parser must target our (href-sanitizing, strikethrough/highlight-bearing)
// schema rather than prosemirror-markdown's default — otherwise parsed docs carry
// the default schema and mismatch the editor view. Reuse the (now extended)
// tokenizer; use our extended token map so `~~`/`==` map to their marks.
const parser = new MarkdownParser(schema, defaultMarkdownParser.tokenizer, markdownTokens);

// A soft line break stays a "\n" in the text, so a note written one sentence
// per line keeps its lines on save (the default handler makes it a space). The
// serializer writes each line with its container's prefix. A heading is one
// line, so one there (a multi-line setext heading) is still a space.
type SoftBreakState = { top(): { type: NodeType }; addText(text: string): void };
(
  parser as unknown as { tokenHandlers: Record<string, (state: SoftBreakState) => void> }
).tokenHandlers.softbreak = (state) =>
  state.addText(state.top().type === schema.nodes.heading ? " " : "\n");

// A hard break in a heading (a setext heading's line ending in two spaces or
// `\`) is a space too: a heading cannot hold one, and content it rejects
// would drop the whole heading on load.
type HardBreakState = SoftBreakState & { addNode(type: NodeType): unknown };
(
  parser as unknown as { tokenHandlers: Record<string, (state: HardBreakState) => void> }
).tokenHandlers.hardbreak = (state) => {
  if (state.top().type === schema.nodes.heading) state.addText(" ");
  else state.addNode(schema.nodes.hard_break);
};

// A kept line break must not change what the text loads as. Next to a mark, a
// link, an atom or a hard break, the serializer cannot always tell it starts a
// line. So each top-level block holding one is also written with every break
// as a space, the way saves did before breaks were kept, and keeps its breaks
// only when both load back as the same blocks, marks, links and text. The
// choice is kept per block, so a doc written on every change (the review
// editor) only checks the blocks that changed.
export function docToMarkdown(doc: Node): string {
  const kids: Node[] = [];
  let changed = false;
  let kept = false;
  doc.forEach((block) => {
    const picked = breaksChecked(block);
    if (picked !== block) changed = true;
    else if (checked.has(block)) kept = true;
    kids.push(picked);
  });
  const picked = changed ? doc.copy(Fragment.from(kids)) : doc;
  const md = write(picked);
  // A `%%` comment runs to the next line ending `%%`, across blocks, so a kept
  // break that ends a line that way is only checked here, against the whole
  // doc, and only when some block kept its breaks and the doc can open one.
  if (!kept || !COMMENT_OPENER.test(md)) return md;
  const spaced = write(breaksAsSpaces(doc));
  return loadsAs(md) === loadsAs(spaced) ? md : spaced;
}

/** A line that opens a `%%` comment block: `%%` with no closing `%%` after it. */
export const COMMENT_OPENER = /^[ \t>]*%%(?!.*%%)/m;

const checked = new WeakMap<Node, Node>();

function breaksChecked(block: Node): Node {
  const known = checked.get(block);
  if (known) return known;
  const flat = breaksAsSpaces(block);
  if (flat === block) return block;
  const one = (node: Node) => write(schema.topNodeType.create(null, node));
  // Kept when they load as the editor's own block, or as the spaced version
  // does (which can itself be wrong, after a hard break, as it was before).
  const kept = loadsAs(one(block));
  const own = shapeOf(schema.topNodeType.create(null, block));
  const picked = kept === own || kept === loadsAs(one(flat)) ? block : flat;
  checked.set(block, picked);
  return picked;
}

const write = (doc: Node) => writeMarkdown(linesAsWritten(codeAsWritten(doc)));

/// The doc with each line break in its text as a space, or the same doc when it has none.
function breaksAsSpaces(node: Node): Node {
  if (node.isText) {
    const text = node.text ?? "";
    return text.includes("\n") ? schema.text(text.replace(/\n/g, " "), node.marks) : node;
  }
  if (node.isLeaf || node.type.spec.code) return node;
  let changed = false;
  const kids: Node[] = [];
  node.forEach((child) => {
    const flat = breaksAsSpaces(child);
    if (flat !== child) changed = true;
    kids.push(flat);
  });
  return changed ? node.copy(Fragment.from(kids)) : node;
}

/// What markdown loads as, with runs of spaces, tabs and line breaks in its
/// text as one space. `env` may carry a note's reference definitions.
export function loadsAs(markdown: string, env?: object): string {
  return shapeOf(markdownToDoc(markdown, env));
}

/// A node as `loadsAs` compares it.
export function shapeOf(node: Node): string {
  if (node.isText) {
    return `${JSON.stringify(node.marks)}${(node.text ?? "").replace(/[ \t\n]+/g, " ")}`;
  }
  const kids: string[] = [];
  node.forEach((child) => {
    kids.push(shapeOf(child));
  });
  return `${node.type.name}${JSON.stringify(node.attrs)}[${kids.join(",")}]`;
}

/// The serializer moves whitespace at the edges of an emphasis-like mark
/// (`*`, `**`, `~~`, `==`) outside it, with patterns that only see one line:
/// whitespace before a line break inside such a run, or at its start, drops
/// every later line of the run. So in a run that spans a break, spaces before a
/// break and blank lines are dropped (they would not survive a load anyway),
/// and whitespace at its edges is split off into text without those marks.
const expels = (mark: Mark) => markdownSerializer.marks[mark.type.name]?.expelEnclosingWhitespace;

function marksExpelled(child: Node, prev: Node | undefined): Node[] {
  const text = child.text ?? "";
  if (!child.isText || !child.marks.some(expels)) return [child];
  // Only whitespace. The serializer keeps a mark open across it only while
  // the run it began with is open, so a mark that would open at the
  // whitespace writes a delimiter before a space, which cannot open. Such
  // whitespace takes the marks of the text before it, as written (as the
  // serializer used to write it), and joins that text (a first line of `$$`
  // is then seen whole). A hard break's marks are not open after it.
  if (!/\S/.test(text)) {
    // The serializer does not keep an innermost unescaped mark (inline code)
    // open, so whitespace after it stays outside it.
    const all = prev && prev.type !== schema.nodes.hard_break ? prev.marks : [];
    const last = all[all.length - 1];
    const open =
      last && markdownSerializer.marks[last.type.name]?.escape === false ? all.slice(0, -1) : all;
    if (child.marks.every((m) => !expels(m) || m.isInSet(open))) return [child];
    return [schema.text(text, open)];
  }
  if (!text.includes("\n")) return [child];
  const tidy = text.replace(/[^\S\n]+(?=\n)/g, "").replace(/\n(?:[^\S\n]*\n)+/g, "\n");
  const lead = /^\s*/.exec(tidy)?.[0] ?? "";
  const trail = lead.length < tidy.length ? (/\s*$/.exec(tidy)?.[0] ?? "") : "";
  const mid = tidy.slice(lead.length, tidy.length - trail.length);
  const plain = child.marks.filter((m) => !expels(m));
  const out: Node[] = [];
  if (lead) out.push(schema.text(lead, plain));
  if (mid) out.push(schema.text(mid, child.marks));
  if (trail) out.push(schema.text(trail, plain));
  return out;
}

const isCode = (node: Node) => schema.marks.code.isInSet(node.marks) !== undefined;

/// `line` without the spaces and tabs that end it. A loop, not a regex: a
/// pattern for trailing spaces backtracks through every space in a long run
/// that is not at the end, which is quadratic in the run.
function spacesEndCut(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end--;
  return end === line.length ? line : line.slice(0, end);
}

/// A line break at the end of a text node, before unmarked text, moves to the
/// start of that text. The `text` serializer escapes what starts each line
/// after a break and folds a run of breaks, but only within one node: a break
/// ending a marked run would leave the next node's `# x` unescaped at the start
/// of a line, or a blank line where the next node starts with a break too.
/// Before a hard break the break is dropped. Before anything else (an atom, a
/// link, a marked run) it stays; `docToMarkdown` checks what that line loads as.
function linesAsWritten(node: Node): Node {
  if (node.isTextblock) {
    if (node.type.spec.code) return node;
    const kids: Node[] = [];
    let changed = false;
    // Whitespace that would not load as written is dropped: at a paragraph's
    // start (four spaces or a tab load as indented code, fewer do not load),
    // and before a line break (two spaces load as a hard break). Not inside a
    // code span (its spaces are its text and cannot form either), nor at the
    // start of link text (written after its `[`, so it cannot start code).
    let leading = node.type === schema.nodes.paragraph;
    node.forEach((child) => {
      let cut = child;
      if (child.isText) {
        const lines = (child.text ?? "").split("\n");
        // The last line ends the node, not at a break: its spaces stay.
        // (Code text has no breaks here: `codeAsWritten` made them spaces.)
        let text = lines
          .map((line, i) => (i < lines.length - 1 ? spacesEndCut(line) : line))
          .join("\n");
        // A mark that keeps its spaces writes its delimiter before them.
        const opened = child.marks.length > 0 && !child.marks.some(expels);
        if (leading && !opened) text = text.replace(/^[ \t\n]+/, "");
        if (!text) {
          changed = true;
          return;
        }
        if (text !== child.text) cut = schema.text(text, child.marks);
      }
      leading = false;
      // Whitespace at the very start keeps its marks: the serializer escapes
      // what follows it only while it is still at the start of the block.
      const lead = kids.length === 0 && !/\S/.test(cut.text ?? "x");
      const split = lead ? [cut] : marksExpelled(cut, kids[kids.length - 1]);
      if (split.length !== 1 || split[0] !== child) changed = true;
      kids.push(...split);
    });
    for (let i = 0; i + 1 < kids.length; i++) {
      const a = kids[i] as Node;
      const b = kids[i + 1] as Node;
      const end = a.isText ? /\n[ \t]*$/.exec(a.text ?? "") : null;
      if (!end) continue;
      const rest = (a.text ?? "").slice(0, end.index);
      if (b.isText && b.marks.length === 0) {
        kids[i + 1] = schema.text(`\n${b.text ?? ""}`);
      } else if (b.type !== schema.nodes.hard_break) continue;
      if (rest) kids[i] = schema.text(rest, a.marks);
      else kids.splice(i--, 1);
      changed = true;
    }
    // Spaces ending a node before one that starts with a line break.
    for (let i = 0; i + 1 < kids.length; i++) {
      const a = kids[i] as Node;
      if (!a.isText || isCode(a) || !kids[i + 1]?.text?.startsWith("\n")) continue;
      const rest = spacesEndCut(a.text ?? "");
      if (rest === a.text) continue;
      changed = true;
      if (rest) kids[i] = schema.text(rest, a.marks);
      // Gone: the node before it now ends before the break, so check it too.
      else {
        kids.splice(i, 1);
        i = Math.max(i - 2, -1);
      }
    }
    return changed ? node.copy(Fragment.from(kids)) : node;
  }
  if (node.isLeaf) return node;
  let changed = false;
  const kids: Node[] = [];
  node.forEach((child) => {
    const written = linesAsWritten(child);
    if (written !== child) changed = true;
    kids.push(written);
  });
  return changed ? node.copy(Fragment.from(kids)) : node;
}

/// Inline code as it can be written. An entity under the code mark becomes its
/// character: text in a code span is literal, and the serializer only wraps
/// text nodes in backticks, so the spelling would split the span and fall
/// outside it. A line break becomes a space: code text is written unescaped,
/// so a later line could start a block, and a code span reads one as a space.
function codeAsWritten(doc: Node): Node {
  const found: Array<{ pos: number; node: Node; text: string }> = [];
  doc.descendants((node, pos) => {
    if (!schema.marks.code.isInSet(node.marks)) return;
    if (node.type === schema.nodes.entity) {
      found.push({ pos, node, text: node.attrs.char as string });
    } else if (node.isText && node.text?.includes("\n")) {
      found.push({ pos, node, text: node.text.replace(/\n/g, " ") });
    }
  });
  // Last first, so earlier positions still hold.
  return found.reduceRight((out, { pos, node, text }) => {
    const written = schema.text(text, node.marks);
    return out.replace(pos, pos + node.nodeSize, new Slice(Fragment.from(written), 0, 0));
  }, doc);
}

/// `env` is handed to markdown-it, so a core rule can report what it saw.
export function markdownToDoc(markdown: string, env?: object): Node {
  const parsed = parser.parse(markdown, env);
  if (!parsed) return schema.topNodeType.createAndFill()!;
  return stampTableSources(parsed);
}

export function emptyDoc(): Node {
  return schema.topNodeType.createAndFill()!;
}
