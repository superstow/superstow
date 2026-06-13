import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import type { FrontmatterField, FrontmatterSchema } from "@/lib/notes/schemas";

/**
 * Frontmatter validation — warnings, never blocking. Each
 * problem is a per-field warning the form renders inline; the count drives
 * the save indicator's "N warnings" suffix. The save always proceeds.
 */

export type FieldWarningKind = "required" | "type" | "enum";

export type FieldWarning = {
  readonly key: string;
  readonly kind: FieldWarningKind;
  readonly message: string;
};

function isEmpty(v: FrontmatterValue | undefined): boolean {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  return String(v).length === 0;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;

/** Validate one field's value against its schema declaration. */
function warnField(
  field: FrontmatterField,
  value: FrontmatterValue | undefined,
): FieldWarning | null {
  if (isEmpty(value)) {
    return field.required
      ? { key: field.key, kind: "required", message: `${field.label} needs a value` }
      : null;
  }

  switch (field.kind) {
    case "integer":
      if (typeof value !== "number" && !/^-?\d+$/.test(String(value))) {
        return { key: field.key, kind: "type", message: `${field.label} must be a whole number` };
      }
      return null;
    case "date":
      if (!ISO_DATE.test(String(value))) {
        return {
          key: field.key,
          kind: "type",
          message: `${field.label} must be a date (YYYY-MM-DD)`,
        };
      }
      return null;
    case "datetime":
      if (!ISO_DATETIME.test(String(value))) {
        return { key: field.key, kind: "type", message: `${field.label} must be a datetime` };
      }
      return null;
    case "enum":
      if (field.options && !field.options.includes(String(value))) {
        return {
          key: field.key,
          kind: "enum",
          message: `${field.label} must be one of the listed values`,
        };
      }
      return null;
    default:
      return null;
  }
}

/**
 * Validate a frontmatter record against a schema. Returns one warning per
 * offending field; an empty array means the record satisfies the schema.
 */
export function validateFrontmatter(
  frontmatter: Frontmatter,
  schema: FrontmatterSchema,
): ReadonlyArray<FieldWarning> {
  const warnings: FieldWarning[] = [];
  for (const field of schema.fields) {
    const w = warnField(field, frontmatter[field.key]);
    if (w) warnings.push(w);
  }
  return warnings;
}
