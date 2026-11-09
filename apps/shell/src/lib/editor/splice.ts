import { defaultMarkdownParser } from "prosemirror-markdown";
import type { Node } from "prosemirror-model";
import { COMMENT_OPENER, docToMarkdown, loadsAs, markdownToDoc, shapeOf } from "./serialise";

/**
 * Source-preserving save. The serializer cannot write back the syntax a note
 * was written in (setext headings, `_em_`, `1)` lists, reference links and the
 * rest), so saving the whole doc through it rewrites a note around one changed
 * word. Instead, keep the markdown a doc came from and the source range of each
 * top-level block. On save, a block the user did not touch is written as its
 * original text, and so is the text between two such blocks that are still
 * neighbours (blank lines, reference definitions). Only edited or new blocks go
 * through the serializer, with its normalisations (see `markdownSerializer`).
 *
 * A block counts as untouched when it is the same node object as one loaded
 * (ProseMirror shares untouched nodes between transactions), or equal to the
 * loaded block in the slot it sits in (what an undo makes). A block equal to
 * the one its slot held at the last load, before saves wrote it anew, writes
 * that load's text.
 *
 * Original text was only known to stand apart beside its original neighbours.
 * Each seam beside a serialised block is checked by parsing it with its two
 * blocks; one that joins them (a single newline before a new list, an indented
 * block after one, an unclosed code fence) gets a blank line, or failing that
 * the untouched neighbour is serialised too.
 */

/**
 * `type` is the block's top-level token type, when known, so a check need not
 * parse it. `loaded` is the block that stood in its slot at the last load, and
 * its text, when a save has since written the slot anew: an undo back to it
 * writes that text again, not the serializer's.
 */
type Block = {
  node: Node;
  from: number;
  to: number;
  type?: string;
  loaded?: { node: Node; text: string };
};

export type SourceMap = {
  /** The markdown the blocks' ranges point into. */
  src: string;
  blocks: Block[];
  byNode: Map<Node, number>;
  /** The reference definitions in `src`, by label (see `refsOf`). */
  refs: string;
  /** The ranges could not be trusted: the whole doc is serialised. */
  fallback: boolean;
};

type BlockToken = {
  block: boolean;
  level: number;
  nesting: number;
  type: string;
  map: [number, number] | null;
};
type Sink = {
  blockMaps?: Array<[number, number]>;
  blockTypes?: string[];
  /** Filled by markdown-it: each reference definition, by normalised label. */
  references?: Record<string, unknown>;
};
type CoreState = { tokens: BlockToken[]; env: Sink | undefined };
type Core = { core: { ruler: { push(name: string, rule: (state: CoreState) => void): void } } };

// Report each top-level block's line range (or type) to the caller that asked
// for it, so a load does not tokenize the note a second time. Pushed last, after the rules
// that rewrite tokens (callouts), which keep their ranges.
const tokenizer = defaultMarkdownParser.tokenizer as unknown as Core & {
  __mvBlockMaps?: boolean;
  parse(src: string, env: object): unknown;
};
if (!tokenizer.__mvBlockMaps) {
  tokenizer.core.ruler.push("mv_block_maps", (state) => {
    const env = state.env;
    if (!env?.blockMaps && !env?.blockTypes) return;
    for (const tok of state.tokens) {
      if (!tok.block || tok.level !== 0 || tok.nesting === -1 || !tok.map) continue;
      env.blockMaps?.push(tok.map);
      env.blockTypes?.push(tok.type);
    }
  });
  tokenizer.__mvBlockMaps = true;
}

/** Where each line starts, ending lines as markdown-it does: at `\n`, `\r\n` or a lone `\r`. */
function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (c === 10 || (c === 13 && src.charCodeAt(i + 1) !== 10)) starts.push(i + 1);
  }
  return starts;
}

/** A note's reference definitions, in a form two notes can be compared by. */
function refsOf(env: Sink): string {
  const refs = Object.entries(env.references ?? {});
  return JSON.stringify(refs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** Each block's index by node. A node placed twice (a copy-drag) keeps its first. */
function indexByNode(blocks: Block[]): Map<Node, number> {
  const byNode = new Map<Node, number>();
  blocks.forEach((b, i) => {
    if (!byNode.has(b.node)) byNode.set(b.node, i);
  });
  return byNode;
}

/** Each top-level block's text range in `src`, from its line range, without its line ending. */
function rangesOf(
  src: string,
  lines: Array<[number, number]>,
): Array<{ from: number; to: number }> {
  const starts = lineStarts(src);
  return lines.map(([first, end]) => {
    const from = starts[first] ?? src.length;
    let to = end < starts.length ? (starts[end] ?? src.length) - 1 : src.length;
    while (to > from && (src[to - 1] === "\n" || src[to - 1] === "\r")) to--;
    return { from, to };
  });
}

function sourceMap(src: string, doc: Node, env: Required<Sink>): SourceMap {
  const refs = refsOf(env);
  const lines = env.blockMaps;
  // One top-level token per top-level node, or the ranges cannot be trusted.
  if (lines.length !== doc.childCount)
    return { src, blocks: [], byNode: new Map(), refs, fallback: true };
  const blocks = rangesOf(src, lines).map(
    (range, i): Block => ({ ...range, node: doc.child(i), type: env.blockTypes[i] }),
  );
  return { src, blocks, byNode: indexByNode(blocks), refs, fallback: false };
}

/** Parse a note, keeping the map its next save splices against. */
export function loadMarkdown(src: string): { doc: Node; map: SourceMap } {
  const env: Required<Sink> = { blockMaps: [], blockTypes: [], references: {} };
  const doc = markdownToDoc(src, env);
  return { doc, map: sourceMap(src, doc, env) };
}

/**
 * The text of `map.src` round its top-level blocks: before the first, between
 * each two, and after the last. It holds only blank lines and reference
 * definitions. A note of no blocks is all one gap.
 */
function gapsOf(map: SourceMap): string[] {
  const { src } = map;
  let ranges: Array<{ from: number; to: number }> = map.blocks;
  if (map.fallback) {
    const env: Required<Pick<Sink, "blockMaps">> = { blockMaps: [] };
    tokenizer.parse(src, env);
    ranges = rangesOf(src, env.blockMaps);
  }
  const gaps: string[] = [];
  let at = 0;
  for (const { from, to } of ranges) {
    gaps.push(src.slice(at, from));
    at = to;
  }
  gaps.push(src.slice(at));
  return gaps;
}

type Ref = { title: string; href: string };

/** The reference definitions `md` makes, by normalised label. */
function refsIn(md: string): Record<string, Ref> {
  const env: Sink = { references: {} };
  tokenizer.parse(md, env);
  return env.references as Record<string, Ref>;
}

/**
 * A run of definitions, one piece per definition where each stands alone as
 * one, so a single label can be dropped; otherwise the run whole.
 */
function definitionsOf(run: string): string[] {
  const pieces = run
    .split(/\r\n?(?= {0,3}\[)|\n(?= {0,3}\[)/)
    .map((piece) => piece.trim())
    .filter(Boolean);
  if (pieces.length < 2) return [run];
  const alone = pieces.every((piece) => {
    const env: Required<Pick<Sink, "blockMaps" | "references">> = { blockMaps: [], references: {} };
    tokenizer.parse(piece, env);
    return env.blockMaps.length === 0 && Object.keys(env.references).length > 0;
  });
  return alone ? pieces : [run];
}

/** A definition of `label` written anew, from what a note loaded it as. */
function definition(label: string, { href, title }: Ref): string {
  const dest =
    href === "" || /[\s<>()\\]/.test(href) ? `<${href.replace(/[<>\\]/g, "\\$&")}>` : href;
  const named = title ? ` "${title.replace(/["\\&]/g, "\\$&")}"` : "";
  return `[${label.toLowerCase()}]: ${dest}${named}`;
}

/**
 * The whole doc through the serializer, which writes every link inline. The
 * note's leading blank lines and definitions stay at the start, its other
 * definitions go to the end in the order they were written (so the first of
 * a label still wins), and its trailing line endings stay: text kept as it
 * was written (a table) can still link through a definition. One inside a
 * quote or a list still in the doc, which the serializer leaves out, is
 * written again from what the note loaded it as, ahead of the rest. Where the definitions would
 * change what the doc loads as (a task's `[x]` beside a definition of `x`),
 * those whose target it then links to more often are dropped, then the rest.
 */
function wholeDoc(doc: Node, map: SourceMap): { markdown: string; map: SourceMap } {
  const plain = docToMarkdown(doc);
  const gaps = gapsOf(map);
  let head = gaps.length > 1 ? (gaps[0] as string) : "";
  let tail = gaps[gaps.length - 1] as string;
  if (gaps.length === 1) {
    head = tail.trimEnd();
    tail = tail.slice(head.length).replace(/[^\r\n]/g, "");
  }
  const defs = gaps
    .slice(1, -1)
    .map((gap) => gap.trim())
    .filter(Boolean);
  let end = tail;
  if (tail.trim()) {
    defs.push(tail.trim());
    end = tail.match(/[\r\n]*$/)?.[0] ?? "";
  }
  const blank = head.trim() === "";
  const bare = `${blank ? head : ""}${plain}${end}`;
  const refs = JSON.parse(map.refs) as Array<[string, Ref]>;
  let markdown = bare;
  if (!blank || defs.length > 0 || refs.length > 0) {
    // Head first: it was first in the note, so its labels win there too.
    const found = refs.length > 0 ? refsIn([head, ...defs].join("\n\n")) : {};
    // Only a quote or list still in the doc keeps its definitions: one deleted
    // or replaced by another kind of block takes them with it, as they cannot
    // be seen to be deleted on their own.
    const held = new Set<string>();
    if (refs.length > 0 && !map.fallback) {
      for (const [i, j] of slots(doc, map).entries()) {
        const b = j !== null ? map.blocks[j] : undefined;
        if (b?.node.type !== doc.child(i).type) continue;
        const text = b ? map.src.slice(b.from, b.to) : "";
        if (!text.includes("]:")) continue;
        for (const entry of Object.entries(refsIn(text))) held.add(JSON.stringify(entry));
      }
    }
    const nested = refs
      .filter(([label, ref]) => JSON.stringify(found[label]) !== JSON.stringify(ref))
      .filter((entry) => held.has(JSON.stringify(entry)))
      .map(([label, ref]) => definition(label, ref));
    const wanted = new Set([loadsAs(bare), shapeOf(doc)]);
    const write = (start: string, rest: string[]) => {
      const body = [plain, ...rest].filter(Boolean).join("\n\n");
      // Leading blank lines stay; definitions there stand apart from the body.
      let lead = blank ? head : "";
      if (start.trim()) lead = body ? `${start.trimEnd()}\n\n` : start.trimEnd();
      const text = `${lead}${body}${end}`;
      const loaded = markdownToDoc(text);
      return { text, loaded, fits: wanted.has(shapeOf(loaded)) };
    };
    const first = write(head, [...nested, ...defs]);
    if (first.fits) markdown = first.text;
    else {
      const extra = linkTargets(first.loaded);
      for (const [href, count] of linkTargets(doc)) extra.set(href, (extra.get(href) ?? 0) - count);
      const clear = (text: string) =>
        !Object.values(refsIn(text)).some(({ href }) => (extra.get(href) ?? 0) > 0);
      // A run that holds a clashing label is split, so its others stay.
      const pick = (run: string) => (clear(run) ? [run] : definitionsOf(run).filter(clear));
      const start = blank || clear(head) ? head : pick(head.trim()).join("\n\n");
      const second = write(start, [...nested.filter(clear), ...defs.flatMap(pick)]);
      if (second.fits) markdown = second.text;
    }
  }
  const reloaded = loadMarkdown(markdown);
  // The text is indexed so the next save can splice against it, but only when
  // it loads back as the same blocks: otherwise a range could stand for its
  // neighbour's node, and an untouched block be written as another's text.
  let same = !reloaded.map.fallback && reloaded.doc.childCount === doc.childCount;
  for (let i = 0; same && i < doc.childCount; i++) same = reloaded.doc.child(i).eq(doc.child(i));
  if (!same) return { markdown, map: { ...reloaded.map, fallback: true } };
  const blocks = reloaded.map.blocks.map((b, i) => ({ ...b, node: doc.child(i) }));
  return { markdown, map: { ...reloaded.map, blocks, byNode: indexByNode(blocks) } };
}

/** The top-level block types `md` parses to, and the line each starts on. */
function blocksOf(md: string): { types: string[]; starts: number[] } {
  const env: Required<Pick<Sink, "blockTypes" | "blockMaps">> = { blockTypes: [], blockMaps: [] };
  tokenizer.parse(md, env);
  return { types: env.blockTypes, starts: env.blockMaps.map(([first]) => first) };
}

/** A seam with blank lines round what it holds (reference definitions). */
function apart(seam: string): string {
  const held = seam.trim();
  return held ? `\n\n${held}\n\n` : "\n\n";
}

/** A single top-level node as markdown, with no trailing newline. */
function blockMarkdown(node: Node): string {
  return docToMarkdown(node.type.schema.topNodeType.create(null, node)).replace(/\n+$/, "");
}

/**
 * Which loaded block each top-level node stands in for, or null for one that
 * is new. A run of changed nodes exactly as long as the run of loaded blocks it
 * sits between is those blocks edited in place, so it keeps their seams.
 */
function slots(doc: Node, map: SourceMap): Array<number | null> {
  const { blocks, byNode } = map;
  const out: Array<number | null> = [];
  const claimed = new Set<number>();
  let expect = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const node = doc.child(i);
    // A second copy of a node (a copy-drag) is new: the first keeps its slot.
    let j = byNode.get(node) ?? null;
    if (j !== null && claimed.has(j)) j = null;
    if (j === null && expect < blocks.length && !claimed.has(expect)) {
      if (node.eq((blocks[expect] as Block).node)) j = expect;
    }
    if (j !== null) claimed.add(j);
    out.push(j);
    expect = j !== null ? j + 1 : expect + 1;
  }
  let i = 0;
  while (i < out.length) {
    if (out[i] !== null) {
      i++;
      continue;
    }
    let end = i;
    while (end < out.length && out[end] === null) end++;
    const before = i > 0 ? (out[i - 1] as number) : -1;
    const after = end < out.length ? (out[end] as number) : blocks.length;
    if (after - before - 1 === end - i) for (let k = i; k < end; k++) out[k] = before + 1 + (k - i);
    i = end;
  }
  return out;
}

/**
 * The note as markdown, and the map the next save splices against. An edited
 * block is serialised; everything else is copied from `map.src`.
 */
export function spliceMarkdown(doc: Node, map: SourceMap): { markdown: string; map: SourceMap } {
  if (map.fallback) return wholeDoc(doc, map);
  const { src, blocks } = map;
  const slot = slots(doc, map);
  const gap = (k: number) =>
    src.slice(
      k === 0 ? 0 : (blocks[k - 1] as Block).to,
      k === blocks.length ? src.length : (blocks[k] as Block).from,
    );
  const n = doc.childCount;
  const own: boolean[] = [];
  // The text a block is written back as from its slot's last load. It is not
  // its neighbours' original company, so its seams are checked like an edit's.
  const restored: Array<string | null> = [];
  const pieces: string[] = [];
  for (let i = 0; i < n; i++) {
    const node = doc.child(i);
    const j = slot[i] ?? null;
    const block = j !== null ? (blocks[j] as Block) : undefined;
    own[i] = block !== undefined && (map.byNode.get(node) === j || node.eq(block.node));
    const loaded = own[i] ? undefined : block?.loaded;
    restored[i] = loaded && node.eq(loaded.node) ? loaded.text : null;
    pieces[i] =
      block && own[i] ? src.slice(block.from, block.to) : (restored[i] ?? blockMarkdown(node));
  }
  // seams[i] goes before pieces[i]. The original text between two loaded
  // blocks that are still neighbours is kept; reference definitions in it get
  // blank lines when a block beside them is serialised, which could take them in.
  const kept = new Set<number>([0, blocks.length]);
  const seams: string[] = [""];
  const keptSeam: boolean[] = [true];
  for (let i = 1; i < n; i++) {
    const prev = slot[i - 1] ?? null;
    const j = slot[i] ?? null;
    keptSeam[i] = prev !== null && j === prev + 1;
    if (keptSeam[i]) {
      kept.add(j as number);
      const seam = gap(j as number);
      seams[i] = own[i - 1] && own[i] ? seam : seam.trim() ? apart(seam) : seam;
    } else seams[i] = "\n\n";
  }
  // A seam that was not kept may have held reference definitions an untouched
  // block still links through: move them to the end rather than drop them.
  const orphans: string[] = [];
  for (let k = 1; k < blocks.length; k++) {
    if (!kept.has(k) && gap(k).trim()) orphans.push(gap(k).trim());
  }
  const lastInPlace = slot[n - 1] === blocks.length - 1;
  // What follows the last block when it is no longer what followed it.
  const followed = orphans.length > 0 || (!lastInPlace && gap(blocks.length).trim() !== "");

  const shapes = new Map<number, string[]>();
  const shape = (i: number) => {
    const cached = shapes.get(i);
    if (cached) return cached;
    const known = own[i] ? (blocks[slot[i] as number] as Block).type : undefined;
    if (known) return [known];
    const found = blocksOf(pieces[i] as string).types;
    shapes.set(i, found);
    return found;
  };
  // Junction i is the seam before block i: checked beside a serialised block,
  // and between untouched blocks that were not neighbours (a list then indented
  // code, once the paragraph between them is gone). Junction n is the end of
  // the note, checked with a stand-in paragraph for what follows the last block.
  // The second block must also start where it was written: an unclosed fence
  // then a new code block parse as two fences, paired the wrong way. A block
  // that writes nothing (an emptied paragraph) is see-through: the blocks
  // either side of it are checked against each other.
  // Every junction in a run of empty blocks has the same two ends, so ends and
  // results are kept until a seam or piece changes (a pasted run of empties
  // would otherwise cost the square of its length).
  const reach = new Map<number, number>();
  const checks = new Map<string, boolean>();
  const changed = () => {
    reach.clear();
    checks.clear();
  };
  const toward = (from: number, step: 1 | -1, stop: number) => {
    let at = from;
    const passed: number[] = [];
    while (at !== stop && shape(at).length === 0) {
      const known = reach.get(at * 2 + (step > 0 ? 1 : 0));
      if (known !== undefined) {
        at = known;
        break;
      }
      passed.push(at);
      at += step;
    }
    for (const p of passed) reach.set(p * 2 + (step > 0 ? 1 : 0), at);
    return at;
  };
  const ends = (i: number) => ({ l: toward(i - 1, -1, 0), r: toward(i, 1, n) });
  const fits = (i: number) => {
    // A run of empty blocks that reaches the end is checked like the end.
    const { l, r } = ends(i);
    const key = `${l}:${r}`;
    const known = checks.get(key);
    if (known !== undefined) return known;
    const result = fitsBetween(l, r);
    checks.set(key, result);
    return result;
  };
  const fitsBetween = (l: number, r: number) => {
    let lead = pieces[l] as string;
    for (let k = l + 1; k < r; k++) lead += `${seams[k]}${pieces[k]}`;
    lead += r < n ? seams[r] : "\n\n";
    const before = shape(l);
    const after = r < n ? shape(r) : ["paragraph_open"];
    const got = blocksOf(`${lead}${r < n ? pieces[r] : "x"}`);
    const want = [...before, ...after];
    if (got.types.length !== want.length || got.types.some((t, k) => t !== want[k])) return false;
    return got.starts[before.length] === lineStarts(lead).length - 1;
  };
  const todo: number[] = [];
  for (let i = 1; i < n; i++) if (!own[i - 1] || !own[i] || !keptSeam[i]) todo.push(i);
  if (followed && own[n - 1]) todo.push(n);
  const widened = new Set<number>();
  let stuck = false;
  let openEnd = false;
  for (let i = todo.pop(); i !== undefined; i = todo.pop()) {
    if (fits(i)) continue;
    // A blank line first; then two, which end a list whose last item is empty.
    if (i < n && !widened.has(i)) {
      widened.add(i);
      const seam = apart(seams[i] as string);
      seams[i] = seam;
      changed();
      if (fits(i)) continue;
      seams[i] = `${seam}\n`;
      changed();
      if (fits(i)) continue;
      seams[i] = seam;
      changed();
    }
    // Serialise an untouched neighbour if that makes the two stand apart.
    let fixed = false;
    const { l, r } = ends(i);
    for (const k of r < n ? [l, r] : [l]) {
      if (!own[k] && restored[k] === null) continue;
      const original = pieces[k] as string;
      const wasOwn = own[k] as boolean;
      const wasRestored = restored[k] ?? null;
      own[k] = false;
      restored[k] = null;
      pieces[k] = blockMarkdown(doc.child(k));
      shapes.delete(k);
      changed();
      if (fits(i)) {
        fixed = true;
        if (k === l && k > 0) todo.push(k);
        if (k === r && r + 1 < n) todo.push(r + 1);
        if (k === n - 1 && i !== n && followed) todo.push(n);
        break;
      }
      own[k] = wasOwn;
      restored[k] = wasRestored;
      pieces[k] = original;
      shapes.delete(k);
      changed();
    }
    if (!fixed) {
      stuck = true;
      if (ends(i).r === n) openEnd = true;
    }
  }

  // The text after the last block stays as it was only beside the block it
  // followed, untouched; otherwise what it holds (reference definitions) moves
  // with the orphans and only its line endings stay.
  let tail = blocks.length > 0 ? gap(blocks.length) : "";
  const held = !(lastInPlace && own[n - 1]) && tail.trim() ? [tail.trim()] : [];
  if (held.length > 0) tail = tail.match(/[\r\n]*$/)?.[0] ?? "";
  const moved = [...orphans, ...held];
  // The text before the first block likewise (a definition there could take a
  // new first paragraph written as `(...)` in as its title).
  let head = blocks.length > 0 ? gap(0) : "";
  if (head.trim() && !(slot[0] === 0 && own[0])) head = `${head.trimEnd()}\n\n`;
  // Moved definitions go at the end, unless the last block runs on to the end
  // of the note (an unclosed HTML block) and would take them in: then the start.
  const endOpen = moved.length > 0 && !fits(n);
  // A block left running to the end (an unclosed `<!--`) behind empty blocks
  // would take in the definitions after it: save the whole doc instead.
  if (openEnd && tail.trim()) return wholeDoc(doc, map);
  if (endOpen) head = `${head}${moved.join("\n\n")}\n\n`;

  let out = head;
  const next: Block[] = [];
  for (let i = 0; i < n; i++) {
    out += seams[i];
    const piece = pieces[i] as string;
    next.push({ node: doc.child(i), from: out.length, to: out.length + piece.length });
    out += piece;
  }
  if (moved.length > 0 && !endOpen) out += `\n\n${moved.join("\n\n")}`;
  out += tail;
  // A link in an untouched block is written as it was, `[x][r]`, so it needs
  // its definition. Moving definitions (or the blocks holding them) can put a
  // later one of the same label first, and a block written anew or dropped
  // takes those inside it (in a quote, a list item) with it. Then check the links still resolve as they
  // did, and if not save the whole doc, which writes every link inline.
  // Definitions at the end that stay after the last block keep their order.
  // So do they when blocks were only added after the original last block.
  const lastOld = slot.lastIndexOf(blocks.length - 1);
  const appended =
    lastOld >= 0 && own[lastOld] === true && slot.slice(lastOld + 1).every((j) => j === null);
  const outOfPlace = orphans.length > 0 || (held.length > 0 && !lastInPlace && !appended);
  // An untouched block moved (or copied) ahead of another reorders the
  // definitions inside them.
  let reordered = false;
  for (let i = 0, last = -1; i < n; i++) {
    if (!own[i]) continue;
    if ((slot[i] as number) <= last) reordered = true;
    last = slot[i] as number;
  }
  const ownSlots = new Set(slot.filter((j, i): j is number => j !== null && own[i] === true));
  const dropped = blocks.some((b, j) => !ownSlots.has(j) && src.slice(b.from, b.to).includes("]:"));
  // A block written back as its slot's last load can bring a definition back
  // ahead of the one that now wins.
  const returned = pieces.some((piece, i) => restored[i] !== null && piece.includes("]:"));
  if (outOfPlace || dropped || returned || (reordered && map.refs !== "[]")) {
    const env: Sink = { references: {} };
    tokenizer.parse(out, env);
    if (refsOf(env) !== map.refs) return wholeDoc(doc, map);
  }
  // A seam that could not be fixed, or a `%%` comment (which runs to the next
  // line ending `%%`, across blocks), can join blocks the checks above only
  // see in pairs: then the note is checked whole, and saved whole if its
  // blocks are not the ones written.
  const marker = /^[ \t>]*%%|%%[^\S\r\n]*$/m;
  const comments =
    reordered ||
    pieces.some((piece, i) => !own[i] && marker.test(piece)) ||
    moved.some((text) => marker.test(text));
  // An untouched block that is sealed (a fence, a comment or HTML block,
  // display math) cannot hold an opener left open; any other can, at the start
  // of a line (a setext heading's text, a quote's lazy line). A `> %%` line
  // inside a quote cannot open one at the top level.
  const opener = pieces.some((piece, i) => {
    if (!own[i] || shape(i)[0] === "paragraph_open") return COMMENT_OPENER.test(piece);
    return !SEALED.has(shape(i)[0] as string) && /^[ \t]*%%(?!.*%%)/m.test(piece);
  });
  // Display math likewise runs from a `$$` line to the next line of only
  // `$$`, wherever that is: an untouched block's text keeps such a line now.
  // (after a quote or list marker too, which display math runs past).
  const opensMath = (text: string) => MATH_OPENER.test(text);
  const math =
    (reordered ||
      pieces.some((piece, i) => !own[i] && opensMath(piece)) ||
      moved.some(opensMath)) &&
    MATH_CLOSER.test(out);
  if (stuck || (comments && opener) || math) {
    // Each block must be there, of its type, starting on the line it was written at.
    const got = blocksOf(out);
    const lines = lineStarts(out);
    let line = 0;
    let k = 0;
    for (let i = 0; i < n; i++) {
      const types = shape(i);
      const from = (next[i] as Block).from;
      while (line + 1 < lines.length && (lines[line + 1] as number) <= from) line++;
      if (types.some((t, j) => got.types[k + j] !== t)) return wholeDoc(doc, map);
      if (types.length > 0 && got.starts[k] !== line) return wholeDoc(doc, map);
      k += types.length;
    }
    if (k !== got.types.length) return wholeDoc(doc, map);
  }
  // A block written anew is checked on its own, without the note's
  // definitions: with them, `[[w]]` then `[label]`, or a task's `[x]`, can load
  // as a link. Where they change its links, they must be the editor's own (a
  // table kept as written already holds the link). Text brackets are written
  // escaped, so only a block with a bare `]` not opening an inline link's
  // target can be affected.
  if (map.refs !== "[]") {
    const refs = Object.fromEntries(JSON.parse(map.refs) as Array<[string, unknown]>);
    for (let i = 0; i < n; i++) {
      const piece = pieces[i] as string;
      if (own[i] || !/(?<!\\)\](?!\()/.test(piece)) continue;
      const withRefs = linksOf(markdownToDoc(piece, { references: { ...refs } }));
      if (withRefs === linksOf(markdownToDoc(piece))) continue;
      if (withRefs !== linksOf(doc.child(i))) return wholeDoc(doc, map);
    }
  }
  for (let i = 0; i < n; i++) {
    const found = shapes.get(i);
    const j = slot[i] ?? null;
    const block = j !== null ? (blocks[j] as Block) : undefined;
    const b = next[i] as Block;
    b.type = own[i] ? block?.type : found?.length === 1 ? found[0] : undefined;
    // The slot's last load goes with it: a block written anew remembers the
    // one it replaced, unless that was written as the load's text.
    if (block && own[i]) b.loaded = block.loaded;
    else if (block && restored[i] === null)
      b.loaded = block.loaded ?? { node: block.node, text: src.slice(block.from, block.to) };
  }
  return {
    markdown: out,
    map: { src: out, blocks: next, byNode: indexByNode(next), refs: map.refs, fallback: false },
  };
}

/** A line starting `$$`, after any quote or list markers and any whitespace. */
const MATH_OPENER = /^[^\S\r\n]*(?:>[^\S\r\n]*)*(?:(?:[-+*]|\d+[.)])[^\S\r\n]+)*\$\$/m;
/** A line of only `$$`, as display math closes on (it trims the line). */
const MATH_CLOSER = /^[^\S\r\n]*(?:>[^\S\r\n]*)*\$\$[^\S\r\n]*$/m;

/** Top-level block types whose source cannot run on into what follows. */
const SEALED = new Set(["fence", "code_block", "math_block", "raw_block", "html_block"]);

/** How many links in `node` go to each target. */
function linkTargets(node: Node): Map<unknown, number> {
  const out = new Map<unknown, number>();
  // A run of text nodes under one link (split by other marks) is one link.
  let open: unknown;
  node.descendants((child) => {
    const link = child.isText ? child.marks.find((m) => m.type.name === "link") : undefined;
    const href: unknown = link?.attrs.href;
    if (link && href !== open) out.set(href, (out.get(href) ?? 0) + 1);
    open = link ? href : undefined;
  });
  return out;
}

/** The links (target and text) and inline atoms in `node`, in order. */
function linksOf(node: Node): string {
  const out: string[] = [];
  let open: { href: unknown; text: string } | null = null;
  const flush = () => {
    if (open) out.push(`link ${String(open.href)} ${open.text.replace(/\s+/g, " ").trim()}`);
    open = null;
  };
  node.descendants((child) => {
    if (child.isText) {
      const link = child.marks.find((m) => m.type.name === "link");
      if (link && open && open.href === link.attrs.href) open.text += child.text ?? "";
      else {
        flush();
        if (link) open = { href: link.attrs.href, text: child.text ?? "" };
      }
    } else {
      flush();
      if (child.isInline) out.push(child.type.name);
    }
  });
  flush();
  return out.join("|");
}
