import { defaultMarkdownParser } from "prosemirror-markdown";
import type { Node } from "prosemirror-model";
import { docToMarkdown, markdownToDoc } from "./serialise";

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
 * loaded block in the slot it sits in (what an undo makes).
 */

type Block = { node: Node; from: number; to: number };

export type SourceMap = {
  /** The markdown the blocks' ranges point into. */
  src: string;
  blocks: Block[];
  byNode: Map<Node, number>;
  /** The ranges could not be trusted: the whole doc is serialised. */
  fallback: boolean;
};

type BlockToken = { block: boolean; level: number; nesting: number; map: [number, number] | null };
type CoreState = { tokens: BlockToken[]; env: { blockMaps?: Array<[number, number]> } | undefined };
type Core = { core: { ruler: { push(name: string, rule: (state: CoreState) => void): void } } };

// Report each top-level block's line range to the caller that asked for it, so
// a load does not tokenize the note a second time. Pushed last, after the rules
// that rewrite tokens (callouts), which keep their ranges.
const tokenizer = defaultMarkdownParser.tokenizer as unknown as Core & {
  __mvBlockMaps?: boolean;
  parse(src: string, env: object): unknown;
};
if (!tokenizer.__mvBlockMaps) {
  tokenizer.core.ruler.push("mv_block_maps", (state) => {
    const sink = state.env?.blockMaps;
    if (!sink) return;
    for (const tok of state.tokens) {
      if (tok.block && tok.level === 0 && tok.nesting !== -1 && tok.map) sink.push(tok.map);
    }
  });
  tokenizer.__mvBlockMaps = true;
}

function lineStarts(src: string): number[] {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

function sourceMap(src: string, doc: Node, lines: Array<[number, number]>): SourceMap {
  // One top-level token per top-level node, or the ranges cannot be trusted.
  if (lines.length !== doc.childCount)
    return { src, blocks: [], byNode: new Map(), fallback: true };
  const starts = lineStarts(src);
  const blocks = lines.map(([first, end], i): Block => {
    const from = starts[first] ?? src.length;
    let to = end < starts.length ? (starts[end] ?? src.length) - 1 : src.length;
    while (to > from && src[to - 1] === "\n") to--;
    return { node: doc.child(i), from, to };
  });
  return { src, blocks, byNode: new Map(blocks.map((b, i) => [b.node, i])), fallback: false };
}

/** Parse a note, keeping the map its next save splices against. */
export function loadMarkdown(src: string): { doc: Node; map: SourceMap } {
  const env = { blockMaps: [] as Array<[number, number]> };
  const doc = markdownToDoc(src, env);
  return { doc, map: sourceMap(src, doc, env.blockMaps) };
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
  let expect = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const node = doc.child(i);
    let j = byNode.get(node) ?? null;
    if (j === null && expect < blocks.length && node.eq((blocks[expect] as Block).node)) j = expect;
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
  if (map.fallback) {
    // Serialised whole, as before the splice; the text written is indexed so
    // the next save can splice against it.
    const markdown = docToMarkdown(doc);
    const reloaded = loadMarkdown(markdown).map;
    const usable = !reloaded.fallback && reloaded.blocks.length === doc.childCount;
    return {
      markdown,
      map: usable ? { ...reloaded, ...remap(reloaded, doc) } : { ...reloaded, fallback: true },
    };
  }
  const { src, blocks } = map;
  const slot = slots(doc, map);
  const gap = (k: number) =>
    src.slice(
      k === 0 ? 0 : (blocks[k - 1] as Block).to,
      k === blocks.length ? src.length : (blocks[k] as Block).from,
    );
  const kept = new Set<number>([0, blocks.length]);
  let out = blocks.length > 0 ? gap(0) : "";
  const next: Block[] = [];
  for (let i = 0; i < doc.childCount; i++) {
    const node = doc.child(i);
    const j = slot[i] ?? null;
    if (i > 0) {
      const prev = slot[i - 1] ?? null;
      if (prev !== null && j === prev + 1) {
        out += gap(j);
        kept.add(j);
      } else out += "\n\n";
    }
    const own = j !== null && (map.byNode.get(node) === j || node.eq((blocks[j] as Block).node));
    const piece = own
      ? src.slice((blocks[j] as Block).from, (blocks[j] as Block).to)
      : blockMarkdown(node);
    next.push({ node, from: out.length, to: out.length + piece.length });
    out += piece;
  }
  // A seam that was not kept may have held reference definitions an untouched
  // block still links through: move them to the end rather than drop them.
  const orphans: string[] = [];
  for (let k = 1; k < blocks.length; k++) {
    if (!kept.has(k) && gap(k).trim()) orphans.push(gap(k).trim());
  }
  if (orphans.length > 0) out += `\n\n${orphans.join("\n\n")}`;
  out += blocks.length > 0 ? gap(blocks.length) : "";
  return {
    markdown: out,
    map: {
      src: out,
      blocks: next,
      byNode: new Map(next.map((b, k) => [b.node, k])),
      fallback: false,
    },
  };
}

/** Point a fresh map's blocks at the editor's own nodes, which are equal to its parse. */
function remap(map: SourceMap, doc: Node): Pick<SourceMap, "blocks" | "byNode"> {
  const blocks = map.blocks.map((b, i) => ({ ...b, node: doc.child(i) }));
  return { blocks, byNode: new Map(blocks.map((b, i) => [b.node, i])) };
}
