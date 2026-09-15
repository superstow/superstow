import type { Frontmatter, NoteStructure } from "@/lib/api/types";

/**
 * Client-side validation for the routing-visible metadata fields
 * (path, frontmatter, structure). Mirror enforcement belongs on the
 * server eventually — these rules are the contract Phase 6.5's Rust
 * server will implement against.
 *
 * The defence here isn't authorisation (the server still owns that);
 * it's hygiene — refuse `..` segments and control chars so we don't
 * ship malformed records the server has to reject anyway.
 */

const PATH_MAX_LENGTH = 512;
const FRONTMATTER_KEY_MAX = 64;
const FRONTMATTER_STRING_MAX = 2048;
const FRONTMATTER_TAGS_MAX = 32;
const STRUCTURE_MAX_SECTIONS = 1024;
const STRUCTURE_MAX_PARAGRAPHS_PER_SECTION = 4096;

// U+0000..U+001F (C0 controls) + U+007F (DEL).
// biome-ignore lint/suspicious/noControlCharactersInRegex: this is the whole point
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

const VALID_KEY = /^[a-z][a-z0-9_]*$/i;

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

/**
 * Validate a frontmatter record. Keys must be `[a-z][a-z0-9_]*` and
 * fit `FRONTMATTER_KEY_MAX`; string values can't contain control chars
 * or exceed length caps; arrays must be string-only and within size.
 */
export function validateFrontmatter(fm: Frontmatter): ReadonlyArray<ValidationError> {
  const errors: ValidationError[] = [];
  for (const [key, value] of Object.entries(fm)) {
    if (key.length === 0 || key.length > FRONTMATTER_KEY_MAX) {
      errors.push({ field: `frontmatter.${key}`, reason: "key length out of range" });
    } else if (!VALID_KEY.test(key)) {
      errors.push({
        field: `frontmatter.${key}`,
        reason: "key must match /^[a-z][a-z0-9_]*$/i",
      });
    }
    if (typeof value === "string") {
      if (value.length > FRONTMATTER_STRING_MAX) {
        errors.push({ field: `frontmatter.${key}`, reason: "string value too long" });
      }
      if (CONTROL_CHAR.test(value)) {
        errors.push({
          field: `frontmatter.${key}`,
          reason: "value contains control characters",
        });
      }
    } else if (Array.isArray(value)) {
      if (value.length > FRONTMATTER_TAGS_MAX) {
        errors.push({ field: `frontmatter.${key}`, reason: "too many entries" });
      }
      for (const item of value) {
        if (typeof item !== "string") {
          errors.push({
            field: `frontmatter.${key}`,
            reason: "array entries must be strings",
          });
          break;
        }
        if (item.length > FRONTMATTER_STRING_MAX) {
          errors.push({ field: `frontmatter.${key}`, reason: "array entry too long" });
          break;
        }
        if (CONTROL_CHAR.test(item)) {
          errors.push({
            field: `frontmatter.${key}`,
            reason: "array entry contains control characters",
          });
          break;
        }
      }
    }
  }
  return errors;
}

/**
 * Validate a note structure shape. Caps on counts so a malicious or
 * runaway client can't ship a 1M-paragraph record at the server.
 */
export function validateStructure(s: NoteStructure | null): ReadonlyArray<ValidationError> {
  if (s === null) return ok();
  if (s.sections.length > STRUCTURE_MAX_SECTIONS) {
    return [{ field: "structure", reason: "too many sections" }];
  }
  for (let i = 0; i < s.sections.length; i++) {
    const sec = s.sections[i]!;
    if (typeof sec.id !== "string" || sec.id.length === 0) {
      return [{ field: `structure.sections[${i}].id`, reason: "missing id" }];
    }
    if (sec.paragraphs.length > STRUCTURE_MAX_PARAGRAPHS_PER_SECTION) {
      return [{ field: `structure.sections[${i}]`, reason: "too many paragraphs" }];
    }
  }
  return ok();
}

/** Concat helper for the call sites that validate multiple fields. */
export function joinErrors(
  ...groups: ReadonlyArray<ReadonlyArray<ValidationError>>
): ReadonlyArray<ValidationError> {
  return groups.flat();
}
