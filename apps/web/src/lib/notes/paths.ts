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

/** The parent folder path, or null when the note sits at the root (Unfiled). */
export function parentFolder(path: string | null): string | null {
  if (!path) return null;
  const i = path.lastIndexOf("/");
  return i === -1 ? null : path.slice(0, i);
}

/** The trailing segment — the note's own name, used to re-file it to Unfiled. */
export function leafName(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? path : path.slice(i + 1);
}
