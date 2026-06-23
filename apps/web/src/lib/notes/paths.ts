/**
 * Path prefix helpers for the plaintext `notes.path` hierarchy.
 *
 * Paths are slash-separated and boundary-sensitive: `prefix` matches
 * `path === prefix` and `path.startsWith("prefix/")`, but not a longer
 * segment such as `prefixfoo`.
 */

/** True when `path` is exactly `prefix` or a direct child under it. */
export function isUnderPath(path: string | null, prefix: string): boolean {
  if (!path) return false;
  return path === prefix || path.startsWith(`${prefix}/`);
}
