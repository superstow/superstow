const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/**
 * Allowlist sanitizer for link hrefs. Returns the URL unchanged when it's safe
 * — http/https/mailto, or a scheme-less relative/query/#anchor URL — and "" for
 * anything carrying a dangerous scheme (`javascript:`, `data:`, `vbscript:`,
 * `file:`, …).
 *
 * Applied to BOTH links typed into the editor's link field and parsed markdown (the link mark's
 * `toDOM`), so untrusted content — agent proposals, pasted text — can't smuggle
 * a script URL into a live `<a>`. Sanitizing at render (not storage) keeps the
 * markdown round-trip faithful while neutering the rendered anchor.
 */
export function safeUrl(href: string | null | undefined): string {
  if (!href) return "";
  // Read the scheme the way a browser will. The URL standard drops leading and
  // trailing control characters and spaces, and every tab and newline inside,
  // before it looks for a scheme: "java\tscript:" and "\x01javascript:" both
  // run as javascript:, while a plain regex over the raw text sees no scheme.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
  const value = href.replace(/[\t\n\r]/g, "").replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "");
  // Anything still holding a control character is not a link a person typed.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: as above.
  if (/[\x00-\x1f\x7f]/.test(value)) return "";
  const proto = value.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
  // No scheme → relative URL, query, or in-page anchor — safe.
  if (!proto) return value;
  return SAFE_SCHEMES.has(`${proto}:`) ? value : "";
}
