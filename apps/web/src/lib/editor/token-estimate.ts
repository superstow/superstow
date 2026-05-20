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
