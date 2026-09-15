/**
 * Fuzzy subsequence matching + ranking for the reference picker. Pure
 * and dependency-free so the picker stays a thin consumer: it hands over
 * the candidate list, a query, and accessors for the matchable text and
 * a recency key, and gets back the ordered list.
 */

// Characters that mark a word boundary in a note name — a query char
// matching just after one of these scores a bonus (so "ar" favours
// "auth/refresh" over "search").
const BOUNDARY = /[\s\-_/.]/;

const CONTIGUOUS_BONUS = 8;
const START_BONUS = 6;
const BOUNDARY_BONUS = 4;

/**
 * Case-insensitive subsequence score of `query` against `target`.
 * Returns null when `query` is not a subsequence of `target` (no match).
 * Higher is better. A greedy leftmost match is scored with bonuses for
 * contiguous runs, a match at the very start, and matches just after a
 * word boundary — enough to float the obvious candidate to the top for
 * the short queries the ref picker sees, without a full alignment DP.
 */
export function fuzzyScore(query: string, target: string): number | null {
  const q = query.toLowerCase();
  const t = target.toLowerCase();
  if (q.length === 0) return 0;

  let score = 0;
  let qi = 0;
  let prevMatch = -2;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) continue;
    let bonus = 1;
    if (ti === prevMatch + 1) bonus += CONTIGUOUS_BONUS;
    if (ti === 0) bonus += START_BONUS;
    else if (BOUNDARY.test(t[ti - 1] as string)) bonus += BOUNDARY_BONUS;
    score += bonus;
    prevMatch = ti;
    qi++;
  }
  return qi === q.length ? score : null;
}

type Accessors<T> = {
  /** The text each item is matched + scored against. */
  text: (item: T) => string;
  /** A sortable recency key (e.g. epoch millis); higher = more recent. */
  recency: (item: T) => number;
};

/**
 * Orders `items` for the ref picker:
 * - **Empty query** → most-recently-updated first (recency desc).
 * - **Non-empty query** → fuzzy-subsequence matches only, by score desc,
 *   ties broken by recency desc.
 *
 * Stable for equal keys (preserves the caller's input order), so a list
 * with no recency signal (all-equal keys) renders in its original order.
 */
export function rankByFuzzy<T>(
  items: ReadonlyArray<T>,
  query: string,
  accessors: Accessors<T>,
): ReadonlyArray<T> {
  if (query.trim().length === 0) {
    return items
      .map((item, i) => ({ item, i }))
      .sort((a, b) => accessors.recency(b.item) - accessors.recency(a.item) || a.i - b.i)
      .map((e) => e.item);
  }

  return items
    .map((item, i) => ({ item, i, score: fuzzyScore(query, accessors.text(item)) }))
    .filter((e): e is { item: T; i: number; score: number } => e.score !== null)
    .sort(
      (a, b) =>
        b.score - a.score || accessors.recency(b.item) - accessors.recency(a.item) || a.i - b.i,
    )
    .map((e) => e.item);
}
