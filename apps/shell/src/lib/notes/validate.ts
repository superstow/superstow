/**
 * Client-side validation for a note or folder path. Frontmatter is checked
 * where it is edited (`frontmatter-yaml.ts`), against the server's rules.
 *
 * The defence here isn't authorisation (the server still owns that);
 * it's hygiene — refuse `..` segments and control chars so we don't
 * ship malformed records the server has to reject anyway.
 */

/**
 * The longest path, in characters: Unicode scalar values, not UTF-16 units
 * or bytes, as the bridge counts them. `fixtures/path-cases.json` pins the
 * two sides to the same answers.
 */
const PATH_MAX_CHARS = 512;

// C0 controls (U+0000..U+001F), DEL (U+007F) and C1 controls (U+0080..U+009F).
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the whole point
const CONTROL_CHAR = /[\u0000-\u001f\u007f-\u009f]/;
// The same without C1, which the browser let through until both sides agreed.
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the whole point
const CONTROL_CHAR_BUT_C1 = /[\u0000-\u001f\u007f]/;
const C1_CHAR = /[\u0080-\u009f]/;

/** Whether `path` holds a C1 control (U+0080..U+009F). */
export function hasC1(path: string | null | undefined): boolean {
  return typeof path === "string" && C1_CHAR.test(path);
}

/** Whether `s` holds more than `max` characters, stopping once it knows. */
function longerThan(s: string, max: number): boolean {
  // Each character is one or two UTF-16 units, so the unit count bounds it.
  if (s.length <= max) return false;
  let count = 0;
  for (const _ of s) {
    count += 1;
    if (count > max) return true;
  }
  return false;
}

export type PathOptions = {
  /**
   * Let C1 controls through. Only for a note whose stored path already holds
   * one: the browser allowed them before, and such a note still has to
   * re-seal for a rotation, take another key and move with its folder.
   */
  readonly allowC1?: boolean;
};

/**
 * Why a path string is refused for the explorer / metadata-patch flow, or
 * null when it is fine. `null` is always fine (means "move to Unfiled").
 * Rules: no `..` segments, no control chars, no leading/trailing slash after
 * trim, length cap.
 */
export function pathError(
  path: string | null,
  { allowC1 = false }: PathOptions = {},
): string | null {
  if (path === null) return null;
  if (longerThan(path, PATH_MAX_CHARS)) return `path exceeds ${PATH_MAX_CHARS} characters`;
  if ((allowC1 ? CONTROL_CHAR_BUT_C1 : CONTROL_CHAR).test(path)) {
    return "path contains control characters";
  }
  const trimmed = path.trim();
  if (trimmed !== path) return "path has leading or trailing whitespace";
  if (trimmed.startsWith("/") || trimmed.endsWith("/")) return "path must not start or end with /";
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg.length === 0) return "path contains empty segment";
    if (seg === "." || seg === "..") return "path segment '..' or '.' is not allowed";
  }
  return null;
}
