/**
 * Word-level inline diff for the review surface's suggestion marks.
 *
 * The reviewing spec wants a track-changes / suggesting-mode representation
 * (additions accent-underlined, deletions struck through) rather than a
 * `+`/`-` line diff, which reads like a code review. This computes an
 * intra-text diff over word/whitespace/punctuation tokens via the same
 * longest-common-subsequence shape as `lcs.ts` (line diff), then coalesces
 * runs of the same kind into segments a renderer can wrap directly.
 *
 * O(n·m) over token counts — fine for note-sized prose; swap for Myers if
 * real-world bodies outgrow it (same note as lcs.ts).
 */

export type InlineSegment = {
  readonly kind: "equal" | "added" | "removed";
  readonly text: string;
};

/**
 * Tokenise into runs of word characters, whitespace, and punctuation so the
 * diff aligns on word boundaries and whitespace (including newlines) is
 * preserved verbatim in the output.
 */
function tokenize(text: string): ReadonlyArray<string> {
  if (text === "") return [];
  const normalised = text.replace(/\r\n?/g, "\n");
  return normalised.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]+/gu) ?? [];
}

/**
 * DP-table cell ceiling. Word-level tokenisation makes counts ~10x the line
 * diff, and the table is `(n+1)·(m+1)` numbers, so two very large bodies could
 * allocate hundreds of MB and freeze the tab. Above this, degrade to a coarse
 * "whole block replaced" diff (no per-word marks) rather than risk an OOM —
 * the editor stays the source of truth for accept, the marks are advisory.
 * ~2M cells is well under 100ms and a modest allocation.
 */
const MAX_DP_CELLS = 2_000_000;

export function diffInline(before: string, after: string): ReadonlyArray<InlineSegment> {
  const a = tokenize(before);
  const b = tokenize(after);
  const n = a.length;
  const m = b.length;

  if (n * m > MAX_DP_CELLS) {
    if (before === after) return [{ kind: "equal", text: before }];
    const coarse: InlineSegment[] = [];
    if (before !== "") coarse.push({ kind: "removed", text: before });
    if (after !== "") coarse.push({ kind: "added", text: after });
    return coarse;
  }

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i]![j] =
        a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
    }
  }

  const rev: InlineSegment["kind"][] = [];
  const tokens: string[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      rev.push("equal");
      tokens.push(a[i - 1]!);
      i--;
      j--;
    } else if (dp[i - 1]![j]! > dp[i]![j - 1]!) {
      // Strictly-greater tie-break (matching lcs.ts) so a replacement renders
      // as "removed then added" once the reverse walk is reconstructed forward.
      rev.push("removed");
      tokens.push(a[i - 1]!);
      i--;
    } else {
      rev.push("added");
      tokens.push(b[j - 1]!);
      j--;
    }
  }
  while (i > 0) {
    rev.push("removed");
    tokens.push(a[i - 1]!);
    i--;
  }
  while (j > 0) {
    rev.push("added");
    tokens.push(b[j - 1]!);
    j--;
  }

  // Walk the reverse-order arrays backward — this backward iteration IS the
  // reversal (lcs.ts uses an explicit ops.reverse() instead) — coalescing
  // adjacent same-kind runs into single segments.
  const segments: InlineSegment[] = [];
  for (let k = rev.length - 1; k >= 0; k--) {
    const kind = rev[k]!;
    const text = tokens[k]!;
    const last = segments[segments.length - 1];
    if (last && last.kind === kind) {
      segments[segments.length - 1] = { kind, text: last.text + text };
    } else {
      segments.push({ kind, text });
    }
  }
  return segments;
}
