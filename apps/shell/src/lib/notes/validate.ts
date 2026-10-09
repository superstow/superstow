/**
 * Client-side validation for a note or folder path. Frontmatter is checked
 * where it is edited (`frontmatter-yaml.ts`), against the server's rules.
 *
 * The defence here isn't authorisation (the server still owns that);
 * it's hygiene — refuse `..` segments and control chars so we don't
 * ship malformed records the server has to reject anyway.
 */

const PATH_MAX_LENGTH = 512;

// U+0000..U+001F (C0 controls) + U+007F (DEL).
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the whole point
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

export type ValidationError = { readonly field: string; readonly reason: string };

function ok(): ValidationError[] {
  return [];
}

/**
 * Validate a path string for the explorer / metadata-patch flow. `null`
 * is always valid (means "move to Unfiled"). Rules: no `..` segments,
 * no control chars, no leading/trailing slash after trim, length cap.
 */
export function validatePath(path: string | null): ReadonlyArray<ValidationError> {
  if (path === null) return ok();
  if (path.length > PATH_MAX_LENGTH) {
    return [{ field: "path", reason: `path exceeds ${PATH_MAX_LENGTH} characters` }];
  }
  if (CONTROL_CHAR.test(path)) {
    return [{ field: "path", reason: "path contains control characters" }];
  }
  const trimmed = path.trim();
  if (trimmed !== path) {
    return [{ field: "path", reason: "path has leading or trailing whitespace" }];
  }
  if (trimmed.startsWith("/") || trimmed.endsWith("/")) {
    return [{ field: "path", reason: "path must not start or end with /" }];
  }
  const segments = trimmed.split("/");
  for (const seg of segments) {
    if (seg.length === 0) {
      return [{ field: "path", reason: "path contains empty segment" }];
    }
    if (seg === "." || seg === "..") {
      return [{ field: "path", reason: "path segment '..' or '.' is not allowed" }];
    }
  }
  return ok();
}
