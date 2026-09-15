import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import type { SchemaIssue } from "@/lib/notes/frontmatter-validate";
import { LEGACY_KEY, readLegacy } from "@/lib/notes/schemas";

/**
 * Apply the unambiguous auto-fixes carried by a validation's issues, returning a
 * new frontmatter. The two actions the validator emits:
 *
 *  - `clear`         — drop the offending key (out-of-enum value, or an empty
 *                      optional). Never guesses a replacement value (per spec).
 *  - `shelve_legacy` — move an unknown field's value into the reserved `_legacy`
 *                      object (JSON-stringified, the same carry-over the
 *                      type-change flow uses) rather than dropping it.
 *  - `to_list`       — split a scalar into the list its field expects. A vault
 *                      written elsewhere may carry `tags: one, two`, which is a
 *                      plain string as far as YAML is concerned.
 *
 * Issues without a `normalise` descriptor (missing required, wrong type, unknown
 * type) are left untouched — they need a human. Pure: returns a fresh object.
 *
 * (The spec's "quote a colon-bearing title" auto-fix doesn't apply here: this
 * model carries structured frontmatter, not a YAML block with a title line.)
 */
export function applyNormalise(
  frontmatter: Frontmatter,
  issues: ReadonlyArray<SchemaIssue>,
): Frontmatter {
  let result: Record<string, FrontmatterValue> = { ...frontmatter };
  // Null-prototype accumulator so a key literally named `__proto__` is shelved
  // as an own property (a plain `{}` would hit the prototype setter and drop
  // it) — keeps the "shelve, never drop" guarantee airtight, and is not a
  // pollution vector since values are only ever scalars/string-arrays.
  const shelved: Record<string, FrontmatterValue> = Object.create(null);

  for (const issue of issues) {
    const n = issue.normalise;
    if (!n) continue;
    if (n.action === "clear") {
      delete result[n.key];
    } else if (n.action === "to_list") {
      const value = result[n.key];
      if (typeof value === "string") {
        const items = value
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        // A string of nothing but separators leaves the key cleared rather
        // than holding an empty list that says less than absence does.
        if (items.length > 0) result[n.key] = items;
        else delete result[n.key];
      }
    } else if (n.action === "shelve_legacy") {
      const value = result[n.key];
      if (value !== undefined) {
        shelved[n.key] = value;
        delete result[n.key];
      }
    }
  }

  if (Object.keys(shelved).length > 0) {
    // Merge into any existing `_legacy` carry-over, preserving the wire format
    // (a JSON string, since frontmatter values can't nest objects).
    const merged = { ...readLegacy(result), ...shelved };
    result = { ...result, [LEGACY_KEY]: JSON.stringify(merged) };
  }

  return result;
}
