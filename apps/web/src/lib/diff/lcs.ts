/**
 * Token-level line diff via longest-common-subsequence.
 *
 * Small, zero-dep implementation purpose-built for rendering proposal
 * diffs in the reviewing surface. Splits both inputs on newline, then
 * computes LCS over the resulting line arrays.
 *
 * Algorithmic shape: standard DP table, O(n·m) time and space. For the
 * note sizes mondview deals with (a few thousand lines maximum) this is
 * fine — well under a millisecond per diff in browsers. Replace with a
 * Myers diff or `fast-diff` later if real-world note sizes outgrow this.
 *
 * Output is a list of `DiffOp`s walking left-to-right: each is either
 * `equal` (line present in both), `removed` (in `a` only), or `added`
 * (in `b` only). Renderers turn that into the familiar `-`/`+` view.
 */

export type DiffOp =
  | { readonly kind: "equal"; readonly line: string }
  | { readonly kind: "removed"; readonly line: string }
  | { readonly kind: "added"; readonly line: string };

export function diffLines(a: string, b: string): ReadonlyArray<DiffOp> {
  const aLines = splitLines(a);
  const bLines = splitLines(b);
  return lcsDiff(aLines, bLines);
}

function splitLines(text: string): ReadonlyArray<string> {
  // Empty input → empty array (not `[""]`). Keeps "no content" distinct
  // from "one blank line".
  if (text === "") return [];
  // Normalise CRLF + bare CR to LF so notes touched by mixed-OS clients
  // don't surface spurious `\r` differences in the diff.
  return text.replace(/\r\n?/g, "\n").split("\n");
}

function lcsDiff(a: ReadonlyArray<string>, b: ReadonlyArray<string>): ReadonlyArray<DiffOp> {
  const n = a.length;
  const m = b.length;

  // dp[i][j] = length of LCS for a[0..i) vs b[0..j). One extra row/col
  // of zeros for the base cases.
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      if (a[i - 1] === b[j - 1]) {
        dp[i]![j] = dp[i - 1]![j - 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      ops.push({ kind: "equal", line: a[i - 1]! });
      i--;
      j--;
    } else if (dp[i - 1]![j]! > dp[i]![j - 1]!) {
      // Strictly-greater tie-break keeps `added` ahead of `removed`
      // during the reverse walk; after the final `ops.reverse()` the
      // displayed order is `removed` then `added` for a replacement,
      // which matches the conventional `-`/`+` reading.
      ops.push({ kind: "removed", line: a[i - 1]! });
      i--;
    } else {
      ops.push({ kind: "added", line: b[j - 1]! });
      j--;
    }
  }
  while (i > 0) {
    ops.push({ kind: "removed", line: a[i - 1]! });
    i--;
  }
  while (j > 0) {
    ops.push({ kind: "added", line: b[j - 1]! });
    j--;
  }
  ops.reverse();
  return ops;
}
