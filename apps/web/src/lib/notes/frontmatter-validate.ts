import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import { type FrontmatterField, type FrontmatterSchema, orphanKeys } from "@/lib/notes/schemas";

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

/* ─────────────────────── Schema validator (triage gate) ───────────────────────
 * The shared validator the triage gate enforces and the drafting path warns on.
 * Unlike `validateFrontmatter` (drafting warnings), this classifies each issue
 * hard vs soft and attaches an auto-normalise action where one is unambiguous.
 * Hard issues block accept; soft issues never do. Kept byte-compatible with the
 * Rust validator via the shared fixture corpus (fixtures/schema-validation-cases.json).
 */

export type SchemaStatus = "clean" | "soft" | "hard";

export type SchemaIssueKind =
  | "unknown_type" // `type` is not a registered note type
  | "missing_required" // a required field has no value
  | "wrong_type" // a value doesn't match its field kind
  | "out_of_enum" // an enum value isn't in the allowed set
  | "unknown_field" // a frontmatter key the type's schema doesn't declare
  | "empty_optional" // an optional field is present but empty
  | "parse_error"; // frontmatter isn't a well-formed object (server/JSON path)

export type SchemaSeverity = "hard" | "soft";

/**
 * An unambiguous auto-fix for an issue. Absent when no safe fix exists (e.g. a
 * missing required value can't be invented). Out-of-enum clears rather than
 * guesses a semantic value (per spec).
 */
export type NormaliseAction =
  | { readonly action: "shelve_legacy"; readonly key: string }
  | { readonly action: "clear"; readonly key: string };

export type SchemaIssue = {
  readonly key: string;
  readonly kind: SchemaIssueKind;
  readonly severity: SchemaSeverity;
  readonly message: string;
  readonly normalise?: NormaliseAction;
};

export type SchemaValidation = {
  readonly schema_status: SchemaStatus;
  readonly issues: ReadonlyArray<SchemaIssue>;
};

/** Minimal registry view the validator needs — resolve a type id to its schema. */
export type SchemaResolver = { schemaFor: (type: string) => FrontmatterSchema | null };

/** Type/enum check for a non-empty value. Returns the issue parts, or null. */
function checkFieldType(
  field: FrontmatterField,
  value: FrontmatterValue,
): { kind: SchemaIssueKind; message: string; normalise?: NormaliseAction } | null {
  switch (field.kind) {
    case "integer":
      return typeof value === "number" || /^-?\d+$/.test(String(value))
        ? null
        : { kind: "wrong_type", message: `${field.label} must be a whole number` };
    case "date":
      return ISO_DATE.test(String(value))
        ? null
        : { kind: "wrong_type", message: `${field.label} must be a date (YYYY-MM-DD)` };
    case "datetime":
      return ISO_DATETIME.test(String(value))
        ? null
        : { kind: "wrong_type", message: `${field.label} must be a datetime` };
    case "boolean":
      return typeof value === "boolean" || value === "true" || value === "false"
        ? null
        : { kind: "wrong_type", message: `${field.label} must be true or false` };
    case "tags":
      return Array.isArray(value)
        ? null
        : { kind: "wrong_type", message: `${field.label} must be a list` };
    case "enum":
      return !field.options || field.options.includes(String(value))
        ? null
        : {
            kind: "out_of_enum",
            message: `${field.label} must be one of: ${field.options.join(", ")}`,
            normalise: { action: "clear", key: field.key },
          };
    default:
      return null; // text / link — no structural constraint
  }
}

/**
 * Validate a note's `type` + frontmatter against the registry's schema. The
 * single validator behind both the triage gate (enforced) and drafting
 * (warnings). Pure: no network, no mutation.
 */
export function validateNote(
  type: string,
  frontmatter: Frontmatter,
  registry: SchemaResolver,
): SchemaValidation {
  const schema = registry.schemaFor(type);
  if (!schema) {
    return {
      schema_status: "hard",
      issues: [
        {
          key: "type",
          kind: "unknown_type",
          severity: "hard",
          message: `Unknown note type "${type}"`,
        },
      ],
    };
  }

  const issues: SchemaIssue[] = [];
  for (const field of schema.fields) {
    const value = frontmatter[field.key];
    if (isEmpty(value)) {
      if (field.required) {
        issues.push({
          key: field.key,
          kind: "missing_required",
          severity: "hard",
          message: `${field.label} needs a value`,
        });
      } else if (field.key in frontmatter) {
        // Present but empty — a soft tidy-up, not a violation.
        issues.push({
          key: field.key,
          kind: "empty_optional",
          severity: "soft",
          message: `${field.label} is empty`,
          normalise: { action: "clear", key: field.key },
        });
      }
      continue;
    }
    const t = checkFieldType(field, value as FrontmatterValue);
    if (t) {
      issues.push({
        key: field.key,
        kind: t.kind,
        severity: "hard",
        message: t.message,
        ...(t.normalise ? { normalise: t.normalise } : {}),
      });
    }
  }

  // Unknown extra fields — soft; shelve under `_legacy` rather than drop.
  for (const key of orphanKeys(frontmatter, schema)) {
    issues.push({
      key,
      kind: "unknown_field",
      severity: "soft",
      message: `Unknown field "${key}"`,
      normalise: { action: "shelve_legacy", key },
    });
  }

  const schema_status: SchemaStatus = issues.some((i) => i.severity === "hard")
    ? "hard"
    : issues.length > 0
      ? "soft"
      : "clean";
  return { schema_status, issues };
}
