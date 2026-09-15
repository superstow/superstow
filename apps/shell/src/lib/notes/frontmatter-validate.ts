import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import {
  ANY_REF,
  type FrontmatterField,
  type FrontmatterSchema,
  orphanKeys,
} from "@/lib/notes/schemas";

function isEmpty(v: FrontmatterValue | undefined): boolean {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  return String(v).length === 0;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/;

/* ─────────────────────── Schema validator ───────────────────────
 * The single validator behind both the triage gate (enforced — hard issues
 * block accept) and the drafting path (advisory — warnings, never blocking).
 * It classifies each issue hard vs soft and attaches an auto-normalise action
 * where one is unambiguous. Kept byte-compatible with the Rust validator via
 * the shared fixture corpus (fixtures/schema-validation-cases.json).
 */

export type SchemaStatus = "clean" | "soft" | "hard";

export type SchemaIssueKind =
  | "unknown_type" // `type` is not a registered note type
  | "missing_required" // a required field has no value
  | "wrong_type" // a value doesn't match its field kind
  | "out_of_enum" // an enum value isn't in the allowed set
  | "unknown_ref" // a ref value isn't an existing note of the target type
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
  | { readonly action: "clear"; readonly key: string }
  /**
   * Turn a scalar into a one-or-more item list. A vault written elsewhere may
   * carry `tags: one` or `tags: one, two`, which YAML reads as a plain string
   * -- correctly, since neither is a sequence. The field wants a list, and the
   * user's intent is not in doubt, so this is offered as a fix rather than
   * reported as a type error the reader has to retype by hand.
   */
  | { readonly action: "to_list"; readonly key: string };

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

/** Minimal registry view the validator needs — resolve a type id to its schema,
 *  and (for `ref` fields) the set of existing note ids of a target type. When
 *  `refTargets` is absent, ref fields are shape-checked only (no instance check). */
export type SchemaResolver = {
  schemaFor: (type: string) => FrontmatterSchema | null;
  refTargets?: (refType: string) => ReadonlySet<string>;
};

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
      if (Array.isArray(value)) return null;
      return {
        kind: "wrong_type",
        message: `${field.label} must be a list`,
        // Only a string can be turned into one sensibly; a number or boolean
        // in a tags field is a mistake worth showing rather than papering over.
        ...(typeof value === "string" && value.trim().length > 0
          ? { normalise: { action: "to_list" as const, key: field.key } }
          : {}),
      };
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
    } else if (field.kind === "ref" && field.refType && registry.refTargets) {
      // Instance check: each ref value must be an existing note of the target
      // type. A `multi` ref holds a list of ids; a single ref one id. ANY_REF
      // targets any note, so its message reads "an existing note".
      const targets = registry.refTargets(field.refType);
      const targetLabel = field.refType === ANY_REF ? "note" : field.refType;
      const unknownRef = (): SchemaIssue => ({
        key: field.key,
        kind: "unknown_ref",
        severity: "hard",
        message: `${field.label} must reference an existing ${targetLabel}`,
        normalise: { action: "clear", key: field.key },
      });
      if (field.multi) {
        if (!Array.isArray(value)) {
          issues.push({
            key: field.key,
            kind: "wrong_type",
            severity: "hard",
            message: `${field.label} must be a list`,
          });
        } else if (value.some((m) => String(m).length > 0 && !targets.has(String(m)))) {
          issues.push(unknownRef());
        }
      } else if (!targets.has(String(value))) {
        issues.push(unknownRef());
      }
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
