import type { Node } from "prosemirror-model";

export type DocStats = {
  readonly words: number;
  readonly chars: number;
  readonly refs: number;
};

/**
 * Walks a composer doc once and returns the headline counts the footer
 * surfaces. Words are whitespace-separated runs; chars are codepoints
 * (per JS string length, which is fine for the prompt-budget gist the
 * footer is meant to give). Refs are `ref` atoms — each chip counts
 * once regardless of its display label width.
 */
export function computeDocStats(doc: Node): DocStats {
  let refs = 0;
  doc.descendants((node) => {
    if (node.type.name === "ref") {
      refs += 1;
      return false; // ref is a leaf atom — depends on the composer schema
    }
    return true;
  });

  // ProseMirror's textBetween is the safe source of doc text: it joins
  // mark-split text nodes contiguously (no spurious space across <strong>
  // boundaries) and inserts the block separator across paragraphs. Leaf
  // text "" means ref atoms contribute nothing to text stats — counted
  // separately above.
  const text = doc.textBetween(0, doc.content.size, "\n", "");
  const chars = text.length;
  const words = text.split(/\s+/).filter((s) => s.length > 0).length;

  return { words, chars, refs };
}
