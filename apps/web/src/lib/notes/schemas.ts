import type { Frontmatter, FrontmatterValue, NoteType } from "@/lib/api/types";

/**
 * Per-type frontmatter schemas. Field defs drive the form rendering
 * and the type-change re-validation: orphan fields (keys present on
 * the record but missing from the new type's schema) stay in the data
 * but surface as warnings. Destructive prune is never automatic.
 *
 * `composer` is excluded — composer notes have their own surface
 * (Phase 5) and won't appear in the drafting editor.
 */

export type FrontmatterFieldKind = "text" | "date" | "enum" | "tags";

export type FrontmatterField = {
  readonly key: string;
  readonly label: string;
  readonly kind: FrontmatterFieldKind;
  /** Required fields render above the optional-fields disclosure. */
  readonly required?: boolean;
  /** Required for `enum` fields. The first value is the rendered default. */
  readonly options?: ReadonlyArray<string>;
  readonly placeholder?: string;
};

export type FrontmatterSchema = {
  readonly type: Exclude<NoteType, "composer">;
  readonly label: string;
  readonly fields: ReadonlyArray<FrontmatterField>;
};

// Per-type frontmatter schemas. Required fields render above the
// optional-fields disclosure in the right pane; the `type` discriminator is
// rendered separately and isn't listed here. Labels are the lowercase mono
// field names used in the frontmatter form.
export const SCHEMAS: Readonly<Record<Exclude<NoteType, "composer">, FrontmatterSchema>> = {
  capture: {
    type: "capture",
    label: "Capture",
    fields: [
      { key: "date", label: "date", kind: "date", required: true },
      { key: "tags", label: "tags", kind: "tags" },
      { key: "source", label: "source", kind: "text", placeholder: "browser, voice, …" },
    ],
  },
  decision: {
    type: "decision",
    label: "Decision",
    fields: [
      {
        key: "status",
        label: "status",
        kind: "enum",
        required: true,
        options: ["proposed", "accepted", "superseded", "withdrawn"],
      },
      { key: "date", label: "date", kind: "date", required: true },
      { key: "supersedes", label: "supersedes", kind: "text", placeholder: "note name" },
      { key: "project", label: "project", kind: "text" },
      { key: "tags", label: "tags", kind: "tags" },
    ],
  },
  project: {
    type: "project",
    label: "Project",
    fields: [
      {
        key: "status",
        label: "status",
        kind: "enum",
        required: true,
        options: ["active", "paused", "done", "abandoned"],
      },
      { key: "started", label: "started", kind: "date" },
      { key: "ended", label: "ended", kind: "date" },
      { key: "tags", label: "tags", kind: "tags" },
    ],
  },
  reference: {
    type: "reference",
    label: "Reference",
    fields: [
      { key: "tags", label: "tags", kind: "tags" },
      { key: "source", label: "source", kind: "text", placeholder: "https://…" },
    ],
  },
};

export const NOTE_TYPES: ReadonlyArray<Exclude<NoteType, "composer">> = [
  "capture",
  "decision",
  "project",
  "reference",
];

/**
 * Orphan keys present on the record but not declared by the target
 * type's schema. Used to surface "this field doesn't belong to a
 * <type> note" warnings after a type switch.
 */
export function orphanKeys(
  frontmatter: Frontmatter,
  type: Exclude<NoteType, "composer">,
): ReadonlyArray<string> {
  const known = new Set(SCHEMAS[type].fields.map((f) => f.key));
  return Object.keys(frontmatter).filter((k) => !known.has(k));
}

/**
 * Coerce a string from a text/date input back into the typed
 * `FrontmatterValue` shape declared by the field. Empty strings clear
 * the value (null). For `tags`, splits on comma.
 */
export function coerceFieldValue(field: FrontmatterField, raw: string): FrontmatterValue {
  const trimmed = raw.trim();
  if (trimmed.length === 0 && field.kind !== "tags") return null;
  switch (field.kind) {
    case "tags":
      return trimmed.length === 0
        ? []
        : trimmed
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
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
