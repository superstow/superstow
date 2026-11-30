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

/**
 * Why a name is refused when it holds a `/`. A rename changes a note's name
 * only; putting it in another folder is Move's job, so a separator is refused
 * rather than read as a move.
 */
export const NAME_HAS_SEPARATOR =
  "A name can't contain \u201c/\u201d. Use \u201cMove to\u2026\u201d to change its folder.";

/** `path` with its trailing segment replaced by `leaf`, keeping the folder. */
export function withLeaf(path: string | null, leaf: string): string {
  const parent = parentFolder(path);
  return parent ? `${parent}/${leaf}` : leaf;
}

/**
 * The new `note.path` for a note dragged onto a target folder (or null = root,
 * which unfiles the note by keeping only its leaf name). Boundary-sensitive:
 * the trailing segment is preserved verbatim. Returns null when the note's
 * location would not change (drop onto its own current folder).
 */
export function moveNotePath(notePath: string | null, targetFolder: string | null): string | null {
  const leaf = notePath === null ? null : leafName(notePath);
  if (leaf === null) return null; // an unfiled note stays unfiled
  if (targetFolder === null) return leaf; // drop onto root: unfile
  const next = `${targetFolder}/${leaf}`;
  return next === notePath ? notePath : next;
}

/**
 * Rewrite a note path that lives under `oldPrefix` to live under `newPrefix`
 * instead, preserving the suffix segments verbatim. `newPrefix` may be a bare
 * leaf (the folder was dragged to root). Boundary-safe: only a true descendant
 * (equal to `oldPrefix` or starting with `oldPrefix/`) is rewritten; anything
 * else is returned unchanged. Throws if `oldPrefix` is empty — a move must
 * always name an explicit source folder.
 */
export function rewriteDescendantPath(
  notePath: string | null,
  oldPrefix: string,
  newPrefix: string,
): string | null {
  if (notePath === null) return null;
  if (oldPrefix.length === 0) {
    throw new Error("rewriteDescendantPath: oldPrefix must be non-empty");
  }
  if (notePath === oldPrefix) {
    return newPrefix.length === 0 ? null : newPrefix;
  }
  const suffix = notePath.slice(oldPrefix.length);
  if (!suffix.startsWith("/")) return notePath; // not a descendant
  const rest = suffix.slice(1);
  return newPrefix.length === 0 ? rest : `${newPrefix}/${rest}`;
}

/**
 * Whether `path` is the folder `folderPath` itself or lies below it. Root
 * (`null`) is inside no folder. Unlike `isUnderPath`, an empty `path` is inside
 * an empty `folderPath`, as the bridge's copy of the access rules has it.
 *
 * Folder drag uses it as the self-subtree guard: dropping `folderPath` onto
 * itself or one of its descendants would create a cycle and loop the prefix
 * rewrite, so such a move is rejected, and dropping onto root always passes.
 */
export function isInSubtree(folderPath: string, path: string | null): boolean {
  if (path === null) return false;
  return path === folderPath || isUnderPath(path, folderPath);
}

/**
 * Paths compared ignoring case, the way links resolve and the taken check
 * matches them: `Plan` and `plan` are one place.
 */
export class TakenPaths {
  readonly #keys = new Set<string>();

  constructor(paths: Iterable<string | null | undefined> = []) {
    for (const path of paths) if (path) this.add(path);
  }

  has(path: string): boolean {
    return this.#keys.has(path.toLowerCase());
  }

  add(path: string): this {
    this.#keys.add(path.toLowerCase());
    return this;
  }
}

/**
 * The first free path for a copy of `path`: "x copy", then "x copy 2", "x copy
 * 3" and so on, the way a file manager names them. The transport writes a path
 * as given, so a name already in `taken` would give two rows the same name.
 */
export function copyPath(path: string, taken: TakenPaths): string {
  return firstFreePath(`${path} copy`, taken);
}

/** `base` if it is free, else the first of "base 2", "base 3" and so on that
 *  is. Compared ignoring case, as `TakenPaths` holds them. */
export function firstFreePath(base: string, taken: TakenPaths): string {
  return nextFreePath(base, (path) => taken.has(path));
}

/** `base` if `isTaken` says it is free, else the first free "base 2", "base 3"
 *  and so on. `isTaken` must compare ignoring case. */
export function nextFreePath(base: string, isTaken: (path: string) => boolean): string {
  if (!isTaken(base)) return base;
  let n = 2;
  while (isTaken(`${base} ${n}`)) n++;
  return `${base} ${n}`;
}

/** Every path in `paths` and every folder above one: the places they occupy. */
export function withAncestors(paths: Iterable<string>): Set<string> {
  const out = new Set<string>();
  for (const path of paths) {
    let at: string | null = path;
    while (at !== null && !out.has(at)) {
      out.add(at);
      at = parentFolder(at);
    }
  }
  return out;
}
