/**
 * Coarse token estimate for prompt-length budgeting.
 *
 * Per the composer scope spec, v1 uses a chars-divided-by-four
 * heuristic across the board. The result is
 * displayed with a literal `~` prefix so the user reads it as the
 * estimate it is — within ±20% of family-specific tokenisers for
 * English prose, slightly worse for code, but right-order-of-magnitude.
 *
 * Per-family tokenisers (tiktoken, the Anthropic tokeniser, etc.) are
 * deliberately deferred — each adds ~200KB to the bundle and v1's value
 * is in the "is this ~5K or ~50K?" gist, not in billing-grade precision.
 * A user who needs precision pastes into their model client and reads
 * the count there.
 *
 * Used by 6.U (oversized-ref threshold), 6.W (footer counter), and
 * 6.Z (copy toast).
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * The composer-defaults context window when none is configured. Per the
 * spec, a fresh composer immediately has *some* budget reference rather
 * than no information; it's a UX scaffold, not load-bearing behaviour.
 * Per-composer `context_window` frontmatter and the profile default
 * (which override this) land in later slices.
 */
export const DEFAULT_CONTEXT_WINDOW = 200_000;

/** Default budget-warning threshold, as a percentage of the window. */
export const DEFAULT_TOKEN_BUDGET_WARN_AT = 80;

export type BudgetState = "neutral" | "warm" | "danger";

/**
 * Classifies a token count against an optional context window:
 * - no window (null / 0): always neutral — the user opted out of budget
 *   management, so the counter shows `~N tokens` with no proportion.
 * - below `warnAtPct`% of the window: neutral.
 * - between `warnAtPct`% and 100%: warm (approaching the ceiling).
 * - at or above 100%: danger (over budget; never blocks copy).
 */
export function tokenBudgetState(
  tokens: number,
  contextWindow: number | null,
  warnAtPct: number,
): BudgetState {
  if (!contextWindow || contextWindow <= 0) return "neutral";
  const pct = (tokens / contextWindow) * 100;
  if (pct >= 100) return "danger";
  if (pct >= warnAtPct) return "warm";
  return "neutral";
}

/** Compact display for a context window: 200000 → "200K", 1500 → "2K". */
export function formatContextWindow(n: number): string {
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}
