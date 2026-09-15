const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/**
 * Allowlist sanitizer for link hrefs. Returns the URL unchanged when it's safe
 * — http/https/mailto, or a scheme-less relative/query/#anchor URL — and "" for
 * anything carrying a dangerous scheme (`javascript:`, `data:`, `vbscript:`,
 * `file:`, …).
 *
 * Applied to BOTH toolbar-entered links and parsed markdown (the link mark's
 * `toDOM`), so untrusted content — agent proposals, pasted text — can't smuggle
 * a script URL into a live `<a>`. Sanitizing at render (not storage) keeps the
 * markdown round-trip faithful while neutering the rendered anchor.
 */
export function safeUrl(href: string | null | undefined): string {
  if (!href) return "";
  const value = href.trim();
  const proto = value.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
  // No scheme → relative URL, query, or in-page anchor — safe.
  if (!proto) return value;
  return SAFE_SCHEMES.has(`${proto}:`) ? value : "";
}
