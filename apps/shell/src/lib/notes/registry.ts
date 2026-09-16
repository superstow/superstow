import { createMemo } from "solid-js";
import {
  type Frontmatter,
  type FrontmatterValue,
  isBuiltinNoteType,
  isSystemNoteType,
  type NoteMetadata,
} from "@/lib/api/types";
import {
  ANY_REF,
  type FrontmatterField,
  type FrontmatterFieldKind,
  type FrontmatterSchema,
  SCHEMAS,
  SYSTEM_SCHEMAS,
} from "@/lib/notes/schemas";
import { createNotesStore } from "@/lib/notes/store";

/**
 * Runtime note-type registry.
 *
 * Merges the bundled built-in `SCHEMAS` with user-defined types parsed
 * from notes whose frontmatter `type === "note-type"`. The result drives
 * the frontmatter form, the sidebar groups, the type picker, and the
 * Note types settings panel.
 *
 * Resolution rules:
 *  - A built-in `type_id` always wins over a colliding user-defined type
 *    (the user-defined one is skipped with a warning).
 *  - Two user-defined types with the same `type_id` → most-recently-edited
 *    wins (the other is skipped with a warning).
 *  - A malformed `fields` array skips just that type with a warning naming
 *    the note; the rest of the registry is unaffected.
 *
 * The build is a pure function of the notes list (`buildRegistry`), so it's
 * trivially testable; the reactive accessor (`useTypeRegistry`) memoises it
 * over the shared notes store, which already refetches on `note.updated`.
 */

/* ─────────────────────── Field-type vocabulary ─────────────────────── */

/**
 * The scalar and compound field-type tokens. `list[T]` is parsed
 * separately (it carries an element type), so it isn't a literal here.
 */
const SCALAR_FIELD_TYPES = [
  "string",
  "integer",
  "boolean",
  "date",
  "datetime",
  "enum",
  "link",
] as const;
type ScalarFieldType = (typeof SCALAR_FIELD_TYPES)[number];

const SCALAR_FIELD_TYPE_SET: ReadonlySet<string> = new Set(SCALAR_FIELD_TYPES);

/** Maps the scalar field type onto the form's render kind. */
const SCALAR_KIND: Readonly<Record<ScalarFieldType, FrontmatterFieldKind>> = {
  // `string` and `link` both render as single-line text; `link` autocomplete
  // is a future refinement (the value is still a plain string today).
  string: "text",
  link: "text",
  integer: "integer",
  boolean: "boolean",
  date: "date",
  datetime: "datetime",
  enum: "enum",
};

/* ─────────────────────── Registry shape ─────────────────────── */

export type RegistryWarning = {
  /** A human-readable message; safe to surface in a toast. */
  readonly message: string;
  /** The offending note's id, when the warning is note-scoped. */
  readonly noteId?: string;
};

export type TypeRegistry = {
  /** `type_id → schema`, built-ins plus valid user-defined types. */
  readonly types: ReadonlyMap<string, FrontmatterSchema>;
  /** Non-fatal problems encountered while building (skipped types, conflicts). */
  readonly warnings: ReadonlyArray<RegistryWarning>;
};

/* ─────────────────────── Field parsing ─────────────────────── */

type RawField = Record<string, unknown>;

/**
 * Parse one raw `fields[]` entry into a `FrontmatterField`. Returns a
 * string error message instead of throwing so the caller can name the
 * note and skip the whole type.
 */
function parseField(raw: unknown): { field: FrontmatterField } | { error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: "each field must be an object" };
  }
  const rec = raw as RawField;

  const name = rec.name;
  if (typeof name !== "string" || name.trim().length === 0) {
    return { error: "a field is missing a string `name`" };
  }

  const typeToken = rec.type;
  if (typeof typeToken !== "string" || typeToken.trim().length === 0) {
    return { error: `field "${name}" is missing a string \`type\`` };
  }

  const required = rec.required === undefined ? false : rec.required;
  if (typeof required !== "boolean") {
    return { error: `field "${name}" has a non-boolean \`required\`` };
  }

  const defaultValue = parseDefault(rec.default);
  if (defaultValue.error) {
    return { error: `field "${name}": ${defaultValue.error}` };
  }

  // `list[T]` → tags control. We accept any scalar T (the element type is
  // not separately rendered at v1; the control is a comma list either way),
  // but reject an unknown/empty T so typos surface.
  const listMatch = /^list\[(.+)\]$/.exec(typeToken.trim());
  if (listMatch) {
    const elem = listMatch[1]?.trim() ?? "";
    if (!SCALAR_FIELD_TYPE_SET.has(elem) || elem === "enum") {
      return { error: `field "${name}" has an unknown list element type "${elem}"` };
    }
    return {
      field: makeField(name, "tags", required, defaultValue.value),
    };
  }

  if (!SCALAR_FIELD_TYPE_SET.has(typeToken)) {
    return { error: `field "${name}" has an unknown type "${typeToken}"` };
  }
  const scalar = typeToken as ScalarFieldType;

  let options: ReadonlyArray<string> | undefined;
  if (scalar === "enum") {
    const values = rec.values;
    if (!Array.isArray(values) || values.length === 0) {
      return { error: `enum field "${name}" needs a non-empty \`values\` list` };
    }
    if (!values.every((v) => typeof v === "string")) {
      return { error: `enum field "${name}" has a non-string value in \`values\`` };
    }
    options = values as ReadonlyArray<string>;
  }

  return {
    field: makeField(name, SCALAR_KIND[scalar], required, defaultValue.value, options),
  };
}

function makeField(
  name: string,
  kind: FrontmatterFieldKind,
  required: boolean,
  defaultValue: string | undefined,
  options?: ReadonlyArray<string>,
): FrontmatterField {
  return {
    key: name,
    label: name,
    kind,
    required,
    ...(options ? { options } : {}),
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
  };
}

/** Defaults are stringified for the form layer (scalars + the `today` literal). */
function parseDefault(raw: unknown): { value: string | undefined; error?: string } {
  if (raw === undefined || raw === null) return { value: undefined };
  if (typeof raw === "string") return { value: raw };
  if (typeof raw === "number" || typeof raw === "boolean") return { value: String(raw) };
  return { value: undefined, error: "`default` must be a scalar value" };
}

/* ─────────────────────── User-defined-type parsing ─────────────────────── */

function frontmatterString(fm: Frontmatter, key: string): string | null {
  const v: FrontmatterValue | undefined = fm[key];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

type ParsedType = { schema: FrontmatterSchema } | { error: string };

/** Parse one `note-type` note's frontmatter into a schema. */
function parseTypeNote(note: NoteMetadata): ParsedType {
  const typeId = frontmatterString(note.frontmatter, "type_id");
  if (!typeId) return { error: "missing a `type_id`" };

  // `fields` may arrive as a real array (in-memory) or as a JSON string —
  // the wire `Frontmatter` shape only allows scalar/string-array values, so a
  // type definition serialises its `fields` array to a JSON string on save.
  const rawFieldsValue = note.frontmatter.fields;
  let rawFields: unknown = rawFieldsValue;
  if (typeof rawFieldsValue === "string") {
    try {
      rawFields = JSON.parse(rawFieldsValue);
    } catch {
      return { error: "`fields` is not valid JSON" };
    }
  }
  if (!Array.isArray(rawFields)) {
    return { error: "`fields` must be an array" };
  }

  const fields: FrontmatterField[] = [];
  for (const raw of rawFields) {
    const parsed = parseField(raw);
    if ("error" in parsed) return { error: parsed.error };
    fields.push(parsed.field);
  }

  const description = frontmatterString(note.frontmatter, "description") ?? undefined;

  return {
    schema: {
      type: typeId,
      label: typeId,
      fields,
      ...(description ? { description } : {}),
    },
  };
}

/* ─────────────────────── Build ─────────────────────── */

/**
 * Build the registry from the live notes list. Pure: same input → same
 * output, no I/O. Built-ins are seeded first so they always win collisions.
 */
export function buildRegistry(notes: ReadonlyArray<NoteMetadata>): TypeRegistry {
  const types = new Map<string, FrontmatterSchema>();
  const warnings: RegistryWarning[] = [];

  // 1. Built-in user-facing types (the four). System types stay out of the
  //    registry's user-facing surface but are knowable via isSystemNoteType.
  for (const schema of Object.values(SCHEMAS)) {
    types.set(schema.type, schema);
  }
  // System types are resolvable so their frontmatter validates, but they are
  // NOT in SCHEMAS, which is what the user-facing pickers enumerate. Without
  // this a `type: composer` proposal is an unknown type and a hard violation.
  for (const schema of Object.values(SYSTEM_SCHEMAS)) {
    types.set(schema.type, schema);
  }

  // Track which note currently owns each user-defined id, with its mtime, so
  // a later note with the same id can replace an older one (most-recent wins).
  const ownerMtime = new Map<string, number>();

  for (const note of notes) {
    if (note.type !== "note-type") continue;

    const parsed = parseTypeNote(note);
    if ("error" in parsed) {
      warnings.push({
        message: `Skipped a custom type: ${parsed.error} (note ${note.note_id}).`,
        noteId: note.note_id,
      });
      continue;
    }

    const id = parsed.schema.type;

    // Built-in collision: the built-in wins, the user-defined one is skipped.
    if (isBuiltinNoteType(id) || isSystemNoteType(id)) {
      warnings.push({
        message: `Custom type "${id}" collides with a built-in type and was ignored (note ${note.note_id}). Rename its type_id.`,
        noteId: note.note_id,
      });
      continue;
    }

    const mtime = Date.parse(note.updated_at);
    const incoming = Number.isNaN(mtime) ? 0 : mtime;

    const existing = ownerMtime.get(id);
    if (existing !== undefined) {
      // Two user-defined types share an id. Most-recently-edited wins; a tie
      // keeps the first-seen definition so the merge is deterministic.
      if (incoming > existing) {
        types.set(id, parsed.schema);
        ownerMtime.set(id, incoming);
      }
      warnings.push({
        message: `Two custom types both use type_id "${id}"; the most-recently-edited one wins. Rename one.`,
        noteId: note.note_id,
      });
      continue;
    }

    types.set(id, parsed.schema);
    ownerMtime.set(id, incoming);
  }

  return { types, warnings };
}

/* ─────────────────────── Serialisation (editor → note-type note) ─────────────────────── */

/**
 * The editor's working shape for one custom-type field. Mirrors the
 * on-the-wire `fields[]` entry but uses the form's render kind;
 * `serializeTypeDefinition` maps it back to the on-the-wire vocabulary.
 */
export type TypeFieldDraft = {
  readonly name: string;
  readonly kind: FrontmatterFieldKind;
  readonly required: boolean;
  /** Enum values (comma-free tokens). Only meaningful when kind === "enum". */
  readonly values?: ReadonlyArray<string>;
  readonly default?: string;
};

/** Inverse of `SCALAR_KIND` for the kinds that map 1:1 back to a scalar token. */
const KIND_TO_TYPE: Readonly<Record<FrontmatterFieldKind, string>> = {
  text: "string",
  integer: "integer",
  boolean: "boolean",
  date: "date",
  datetime: "datetime",
  enum: "enum",
  tags: "list[string]",
  // `ref` serialises as `link`; the built-in project/parent refs are defined in
  // SCHEMAS (not round-tripped here). User-defined link fields still parse to text.
  ref: "link",
};

type WireField = {
  name: string;
  type: string;
  required: boolean;
  values?: ReadonlyArray<string>;
  default?: string;
};

/**
 * Serialise a custom-type definition into the frontmatter of a `note-type`
 * note. `fields` becomes a JSON string (the wire `Frontmatter` shape allows
 * only scalar/string-array values). Round-trips through `parseTypeNote`.
 */
export function serializeTypeDefinition(input: {
  typeId: string;
  description?: string;
  fields: ReadonlyArray<TypeFieldDraft>;
}): Frontmatter {
  const wireFields: WireField[] = input.fields.map((f) => {
    const field: WireField = {
      name: f.name,
      type: KIND_TO_TYPE[f.kind],
      required: f.required,
    };
    if (f.kind === "enum" && f.values && f.values.length > 0) field.values = [...f.values];
    if (f.default !== undefined && f.default !== "") field.default = f.default;
    return field;
  });

  return {
    type: "note-type",
    type_id: input.typeId,
    ...(input.description ? { description: input.description } : {}),
    fields: JSON.stringify(wireFields),
  };
}

/** Reconstruct editor drafts from a resolved schema (for the edit form). */
export function draftsFromSchema(schema: FrontmatterSchema): ReadonlyArray<TypeFieldDraft> {
  return schema.fields.map((f) => ({
    name: f.key,
    kind: f.kind,
    required: f.required ?? false,
    ...(f.options ? { values: [...f.options] } : {}),
    ...(f.default !== undefined ? { default: f.default } : {}),
  }));
}

/* ─────────────────────── Reactive accessor ─────────────────────── */

export type TypeRegistryAccessor = {
  /** The current merged registry (rebuilds when notes change). */
  readonly registry: () => TypeRegistry;
  /** Resolve a type id to its schema, or null when unknown. */
  readonly schemaFor: (type: string) => FrontmatterSchema | null;
  /**
   * The user-facing type ids in display order: the four built-ins first
   * (in canonical order), then user-defined types alphabetically. System
   * types (`composer`, `note-type`) are excluded.
   */
  readonly userFacingTypes: () => ReadonlyArray<FrontmatterSchema>;
  /** The live notes the registry is built from (for note-id lookups). */
  readonly notes: () => ReadonlyArray<NoteMetadata>;
  /** `type_id → note_id` for the backing `note-type` notes (most-recent wins). */
  readonly noteIdForType: (typeId: string) => string | null;
  /** The set of live note ids of a given type — the valid targets for a `ref`
   *  field of that type (powers `unknown_ref` validation). */
  readonly refTargets: (refType: string) => ReadonlySet<string>;
};

/**
 * Reactive registry bound to the shared notes store. The store already
 * refetches on `note.updated` (origin-excluded), so editing a `note-type`
 * note rebuilds the registry without any extra subscription here — the
 * `createMemo` recomputes when `liveNotes()` changes. Memoised so the merge
 * runs once per notes-list change, not per reader.
 */
export function createTypeRegistry(): TypeRegistryAccessor {
  const store = createNotesStore();
  const registry = createMemo(() => buildRegistry(store.liveNotes()));

  const schemaFor = (type: string): FrontmatterSchema | null => registry().types.get(type) ?? null;

  const userFacingTypes = createMemo<ReadonlyArray<FrontmatterSchema>>(() => {
    const reg = registry();
    const builtins: FrontmatterSchema[] = [];
    for (const schema of Object.values(SCHEMAS)) {
      const resolved = reg.types.get(schema.type);
      if (resolved) builtins.push(resolved);
    }
    const custom: FrontmatterSchema[] = [];
    for (const schema of reg.types.values()) {
      if (isBuiltinNoteType(schema.type) || isSystemNoteType(schema.type)) continue;
      custom.push(schema);
    }
    custom.sort((a, b) => a.type.localeCompare(b.type));
    return [...builtins, ...custom];
  });

  // type_id → note_id for the backing note-type notes. Most-recently-edited
  // wins, matching the registry's conflict resolution.
  const typeNoteIds = createMemo<ReadonlyMap<string, string>>(() => {
    const index = new Map<string, { noteId: string; mtime: number }>();
    for (const note of store.liveNotes()) {
      if (note.type !== "note-type") continue;
      const id = note.frontmatter.type_id;
      if (typeof id !== "string" || id.length === 0) continue;
      const mtime = Date.parse(note.updated_at);
      const m = Number.isNaN(mtime) ? 0 : mtime;
      const existing = index.get(id);
      if (!existing || m >= existing.mtime) index.set(id, { noteId: note.note_id, mtime: m });
    }
    const flat = new Map<string, string>();
    for (const [id, v] of index) flat.set(id, v.noteId);
    return flat;
  });

  // type → set of live note ids, the valid targets for a ref of that type.
  const refTargetsByType = createMemo<ReadonlyMap<string, ReadonlySet<string>>>(() => {
    const map = new Map<string, Set<string>>();
    for (const note of store.liveNotes()) {
      let set = map.get(note.type);
      if (!set) {
        set = new Set();
        map.set(note.type, set);
      }
      set.add(note.note_id);
    }
    return map;
  });

  // The union of all live *content* note ids — the valid targets for an
  // `ANY_REF` ("any note") ref such as `related`. System notes (composer,
  // note-type definitions) are excluded so validation matches the picker
  // (buildRefOptions), which never offers them.
  const allNoteIds = createMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    for (const note of store.liveNotes()) {
      if (!isSystemNoteType(note.type)) set.add(note.note_id);
    }
    return set;
  });

  return {
    registry,
    schemaFor,
    userFacingTypes: () => userFacingTypes(),
    notes: () => store.liveNotes(),
    noteIdForType: (typeId: string) => typeNoteIds().get(typeId) ?? null,
    refTargets: (refType: string) =>
      refType === ANY_REF ? allNoteIds() : (refTargetsByType().get(refType) ?? EMPTY_REF_SET),
  };
}

const EMPTY_REF_SET: ReadonlySet<string> = new Set();
