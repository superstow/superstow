import type { BuiltinNoteType, Frontmatter, FrontmatterValue } from "@/lib/api/types";

/**
 * Per-type frontmatter schemas. Field defs drive the form rendering
 * and the type-change re-validation: orphan fields (keys present on
 * the record but missing from the new type's schema) stay in the data
 * but surface as warnings. Destructive prune is never automatic.
 *
 * `composer` and `note-type` are system types — they have their own
 * surfaces and never render in the drafting editor's frontmatter form.
 */

/**
 * The frontmatter form's UI control kinds. This is the rendering-side
 * vocabulary; the note-type field-type vocabulary (`string`, `integer`,
 * `boolean`, `date`, `datetime`, `list[T]`, `enum`, `link`) maps onto it
 * in the registry. `text` covers string/integer/link single-line inputs,
 * `tags` covers `list[T]`, `date`/`datetime`/`boolean`/`enum` map 1:1, and
 * `ref` is a picker over notes of a constrained type (its value is a note id).
 */
export type FrontmatterFieldKind =
  | "text"
  | "integer"
  | "boolean"
  | "date"
  | "datetime"
  | "enum"
  | "tags"
  | "ref";

/**
 * The `refType` sentinel for a `ref` field that targets *any* note (not a
 * single constrained type) — used by `related`. Resolves against the union of
 * all live note ids; the picker lists every content note.
 */
export const ANY_REF = "*";

export type FrontmatterField = {
  readonly key: string;
  readonly label: string;
  readonly kind: FrontmatterFieldKind;
  /** Required fields render above the optional-fields disclosure. */
  readonly required?: boolean;
  /** Required for `enum` fields. The first value is the rendered default. */
  readonly options?: ReadonlyArray<string>;
  /** The target note type for a `ref` field (e.g. "project", or `ANY_REF` for
   *  any note); its value is a note id of that type, or empty for unfiled. */
  readonly refType?: string;
  /** A `ref` field that holds a *list* of note ids (e.g. `related`). The value
   *  is a string array; the picker is a multi-select. */
  readonly multi?: boolean;
  readonly placeholder?: string;
  /**
   * Pre-fill for new notes. The literal `today` resolves to the current
   * date/datetime at note-creation time for `date`/`datetime` fields.
   */
  readonly default?: string;
};

export type FrontmatterSchema = {
  readonly type: string;
  readonly label: string;
  readonly fields: ReadonlyArray<FrontmatterField>;
  /** Optional free-form description (user-defined types carry one). */
  readonly description?: string;
  /** True for the four user-facing built-ins (read-only in settings). */
  readonly builtin?: boolean;
};

/**
 * The reserved frontmatter key that holds fields retained across a type
 * change (present in the old schema, absent from the new). A single JSON
 * object shared across all types; never required, never validated, never
 * rendered as a normal field.
 */
export const LEGACY_KEY = "_legacy";

// Per-type frontmatter schemas. Required fields render above the
// optional-fields disclosure in the right pane; the `type` discriminator is
// rendered separately and isn't listed here. Labels are the lowercase mono
// field names used in the frontmatter form.
export const SCHEMAS: Readonly<Record<BuiltinNoteType, FrontmatterSchema>> = {
  capture: {
    type: "capture",
    label: "Capture",
    builtin: true,
    description: "Fast inbox notes — a thought, a link, a quote, a fragment.",
    fields: [
      { key: "date", label: "date", kind: "date", required: true },
      { key: "related", label: "related", kind: "ref", refType: ANY_REF, multi: true },
      { key: "tags", label: "tags", kind: "tags" },
      { key: "source", label: "source", kind: "text", placeholder: "browser, voice, …" },
    ],
  },
  decision: {
    type: "decision",
    label: "Decision",
    builtin: true,
    description: "Architectural or product decisions; survives feature changes.",
    fields: [
      {
        key: "status",
        label: "status",
        kind: "enum",
        required: true,
        options: ["proposed", "accepted", "superseded", "withdrawn"],
      },
      { key: "date", label: "date", kind: "date", required: true },
      { key: "supersedes", label: "supersedes", kind: "ref", refType: "decision" },
      { key: "related", label: "related", kind: "ref", refType: ANY_REF, multi: true },
      { key: "tags", label: "tags", kind: "tags" },
      { key: "source", label: "source", kind: "text", placeholder: "https://…" },
    ],
  },
  reference: {
    type: "reference",
    label: "Reference",
    builtin: true,
    description: "Stable knowledge that doesn't have a status.",
    fields: [
      { key: "related", label: "related", kind: "ref", refType: ANY_REF, multi: true },
      { key: "tags", label: "tags", kind: "tags" },
      { key: "source", label: "source", kind: "text", placeholder: "https://…" },
    ],
  },
};

export const NOTE_TYPES: ReadonlyArray<BuiltinNoteType> = ["capture", "decision", "reference"];

/**
 * Schemas for the system types, kept apart from `SCHEMAS` on purpose.
 *
 * A system type needs a schema so its frontmatter can be VALIDATED -- without
 * one, a proposal carrying `type: composer` is an unknown type and a hard
 * violation, which is why agents could not propose a composer at all. It must
 * not appear in `SCHEMAS`, because the user-facing type pickers enumerate that
 * map: composers are created from their own surface, not by retyping a note.
 *
 * `note-type` stays absent. An agent authoring type definitions is a different
 * and riskier question than an agent drafting a reusable prompt.
 */
export const SYSTEM_SCHEMAS: Readonly<Record<string, FrontmatterSchema>> = {
  composer: {
    type: "composer",
    label: "Composer",
    builtin: true,
    description: "A reusable prompt: managed references plus instructions.",
    // All optional: the composer surface falls back to the user's profile
    // defaults for anything unset, so a proposal that names none is valid.
    fields: [
      { key: "target_model", label: "target_model", kind: "text", placeholder: "Claude, GPT, …" },
      {
        key: "wrapper_format",
        label: "wrapper_format",
        kind: "enum",
        options: ["xml", "markdown", "json", "plain"],
      },
      { key: "context_window", label: "context_window", kind: "integer" },
      { key: "token_budget_warn_at", label: "token_budget_warn_at", kind: "integer" },
      { key: "tags", label: "tags", kind: "tags" },
    ],
  },
};

/**
 * Orphan keys present on the record but not declared by the given
 * schema. Used to surface "this field doesn't belong to a <type> note"
 * warnings after a type switch, and to compute the `_legacy` carry-over.
 * The reserved `_legacy` key and the `type` discriminator are never
 * orphans.
 */
export function orphanKeys(
  frontmatter: Frontmatter,
  schema: FrontmatterSchema,
): ReadonlyArray<string> {
  const known = new Set(schema.fields.map((f) => f.key));
  return Object.keys(frontmatter).filter((k) => k !== LEGACY_KEY && k !== "type" && !known.has(k));
}

/**
 * Result of a type change: the rewritten frontmatter plus the keys that
 * were retained under `_legacy` (for a non-blocking "you have legacy
 * fields" warning). Never destructive — orphaned data is preserved, not
 * dropped.
 */
export type TypeChangeResult = {
  readonly frontmatter: Frontmatter;
  /** Keys moved into `_legacy` by this change (newly retained). */
  readonly retained: ReadonlyArray<string>;
};

/**
 * Read the `_legacy` carry-over object out of frontmatter. `_legacy` is
 * stored as a JSON string because the wire `Frontmatter` shape allows only
 * scalar/string-array values, not nested objects. A malformed blob reads as
 * empty rather than throwing.
 */
export function readLegacy(frontmatter: Frontmatter): Record<string, FrontmatterValue> {
  const raw = frontmatter[LEGACY_KEY];
  if (typeof raw !== "string" || raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, FrontmatterValue>;
    }
  } catch {
    // ignore — corrupt legacy blob reads as empty
  }
  return {};
}

/**
 * Re-shape a note's frontmatter for a type change (`note.set_type`). Keys
 * present on the record but absent from the *next* schema are folded into
 * the reserved `_legacy` object (merged with any pre-existing legacy entries)
 * rather than dropped. The discriminator `type` and existing legacy keys are
 * never treated as orphans. Returns the rewritten frontmatter and the list of
 * newly-retained keys so the caller can surface the warning.
 */
export function applyTypeChange(
  frontmatter: Frontmatter,
  nextSchema: FrontmatterSchema,
): TypeChangeResult {
  const orphans = orphanKeys(frontmatter, nextSchema);
  if (orphans.length === 0) {
    return { frontmatter, retained: [] };
  }

  const legacy = { ...readLegacy(frontmatter) };
  const next: Record<string, FrontmatterValue> = {};
  for (const [k, v] of Object.entries(frontmatter)) {
    if (k === LEGACY_KEY) continue;
    if (orphans.includes(k)) {
      legacy[k] = v;
    } else {
      next[k] = v;
    }
  }
  next[LEGACY_KEY] = JSON.stringify(legacy);
  return { frontmatter: next, retained: orphans };
}

/**
 * Build the initial frontmatter for a new note of the given schema. Required
 * and defaulted fields are pre-filled; the literal `today` resolves to the
 * current date (or datetime) at creation time. The `type` discriminator is
 * always set. `now` is injectable for deterministic tests.
 */
export function defaultsForNewType(schema: FrontmatterSchema, now: Date = new Date()): Frontmatter {
  const fm: Record<string, FrontmatterValue> = { type: schema.type };
  for (const field of schema.fields) {
    if (field.default === undefined) continue;
    if (field.default === "today" && (field.kind === "date" || field.kind === "datetime")) {
      fm[field.key] = field.kind === "date" ? isoDate(now) : now.toISOString();
    } else {
      fm[field.key] = field.default;
    }
  }
  return fm;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Coerce a string from a text/date input back into the typed
 * `FrontmatterValue` shape declared by the field. Empty strings clear
 * the value (null). For `tags`, splits on comma.
 */
export function coerceFieldValue(field: FrontmatterField, raw: string): FrontmatterValue {
  const trimmed = raw.trim();
  if (field.kind === "boolean") return trimmed === "true";
  if (trimmed.length === 0 && field.kind !== "tags") return null;
  switch (field.kind) {
    case "tags":
      return trimmed.length === 0
        ? []
        : trimmed
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
    case "integer": {
      // Keep the raw string if it isn't a clean integer — validation
      // surfaces the mismatch as a warning rather than silently dropping
      // the user's keystrokes (warnings, never blocking).
      return /^-?\d+$/.test(trimmed) ? Number(trimmed) : trimmed;
    }
    default:
      return trimmed;
  }
}

/** Stringify a current value for display in an input. */
export function displayFieldValue(value: FrontmatterValue | undefined): string {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}
