import type { Node } from "prosemirror-model";

export type DocStats = {
  readonly words: number;
  readonly chars: number;
  readonly refs: number;
};

/**
 * Walks a composer doc once and returns the headline counts the footer
 * surfaces. Words are whitespace-separated runs in *prose* (paragraphs
 * and headings) — code_block content is deliberately excluded because
 * a 200-line snippet shouldn't read as 200 prose-words in a prompt-
 * length estimate. Chars stay inclusive of code (the byte count is
 * still meaningful for a model's context budget). Refs are `ref` atoms —
 * each chip counts once regardless of its display label width.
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
  const allText = doc.textBetween(0, doc.content.size, "\n", "");
  const chars = allText.length;

  // For word count, build a prose-only text by walking top-level blocks
  // and skipping code_block. Mid-doc skips create gaps the same way
  // paragraph separators do — joined with the same "\n" so adjacent
  // runs don't collide into a single word.
  const proseChunks: string[] = [];
  doc.forEach((block) => {
    if (block.type.name === "code_block") return;
    proseChunks.push(block.textBetween(0, block.content.size, "\n", ""));
  });
  const proseText = proseChunks.join("\n");
  const words = proseText.split(/\s+/).filter((s) => s.length > 0).length;

  return { words, chars, refs };
}
