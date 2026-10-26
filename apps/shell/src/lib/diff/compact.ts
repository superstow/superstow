import type { InlineSegment } from "@/lib/diff/inline";

/** A gap in a compacted diff: unchanged text left out. */
export type CompactPart = InlineSegment | { readonly kind: "gap" };

/**
 * Shorten an inline diff for a preview: keep every change, and only
 * `context` characters of unchanged text either side of one, cut at a word
 * boundary where possible. Unchanged text that is dropped becomes a gap.
 */
export function compactDiff(
  segments: ReadonlyArray<InlineSegment>,
  context = 60,
): ReadonlyArray<CompactPart> {
  const out: CompactPart[] = [];
  segments.forEach((seg, i) => {
    if (seg.kind !== "equal") {
      out.push(seg);
      return;
    }
    const first = i === 0;
    const last = i === segments.length - 1;
    const text = seg.text;
    // Room for a tail after the previous change and a lead into the next.
    const budget = (first ? 0 : context) + (last ? 0 : context);
    if (text.length <= budget) {
      out.push(seg);
      return;
    }
    if (!first) out.push({ kind: "equal", text: trimEnd(text.slice(0, context)) });
    out.push({ kind: "gap" });
    if (!last) out.push({ kind: "equal", text: trimStart(text.slice(text.length - context)) });
  });
  return out;
}

/** How many separate places change: adjacent removed/added runs count once. */
export function changeCount(segments: ReadonlyArray<InlineSegment>): number {
  let count = 0;
  let inChange = false;
  for (const seg of segments) {
    const changed = seg.kind !== "equal";
    if (changed && !inChange) count++;
    inChange = changed;
  }
  return count;
}

/** Cut back to the last space so a word is not split, if there is one. */
function trimEnd(text: string): string {
  const at = text.lastIndexOf(" ");
  return at > 0 ? text.slice(0, at) : text;
}

/** Cut forward past the first space so a word is not split, if there is one. */
function trimStart(text: string): string {
  const at = text.indexOf(" ");
  return at >= 0 && at < text.length - 1 ? text.slice(at + 1) : text;
}
