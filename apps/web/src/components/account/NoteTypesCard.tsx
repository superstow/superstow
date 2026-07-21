import { createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
import { readDefaultType, writeDefaultType } from "@/lib/account/notes-defaults";
import { ApiErrorResponse } from "@/lib/api/errors";
import {
  createTypeRegistry,
  draftsFromSchema,
  serializeTypeDefinition,
  type TypeFieldDraft,
} from "@/lib/notes/registry";
import type { FrontmatterFieldKind, FrontmatterSchema } from "@/lib/notes/schemas";
import { refetchNotes } from "@/lib/notes/store";
import { transport } from "@/lib/transport";

const FIELD_KINDS: ReadonlyArray<{ kind: FrontmatterFieldKind; label: string }> = [
  { kind: "text", label: "string" },
  { kind: "integer", label: "integer" },
  { kind: "boolean", label: "boolean" },
  { kind: "date", label: "date" },
  { kind: "datetime", label: "datetime" },
  { kind: "enum", label: "enum" },
  { kind: "tags", label: "list" },
];

type EditorState =
  | { mode: "closed" }
  | { mode: "create" }
  | { mode: "edit"; noteId: string; typeId: string };

/**
 * Settings → Note types panel. Lists the default-for-new-notes selector, the
 * four built-in type cards (read-only), and any user-defined types (editable
 * + deletable). A user-defined type is just a `note-type` note created and
 * edited through the normal note API.
 */
export function NoteTypesCard() {
  const registry = createTypeRegistry();
  const [defaultType, setDefaultType] = createSignal(readDefaultType());
  const [editor, setEditor] = createSignal<EditorState>({ mode: "closed" });
  const [error, setError] = createSignal<string | null>(null);

  // The backing `note-type` note for a custom type id (for edit/delete).
  const noteIdFor = (typeId: string): string | null => registry.noteIdForType(typeId);

  function selectDefault(typeId: string) {
    setDefaultType(typeId);
    writeDefaultType(typeId);
  }

  async function saveType(input: {
    typeId: string;
    description: string;
    fields: ReadonlyArray<TypeFieldDraft>;
    existingNoteId?: string;
  }) {
    setError(null);
    const frontmatter = serializeTypeDefinition({
      typeId: input.typeId,
      description: input.description || undefined,
      fields: input.fields,
    });
    try {
      let noteId = input.existingNoteId;
      if (!noteId) {
        // A `note-type` note carries its payload in frontmatter and keeps an
        // empty body forever, so it is created as an unsealed keyless
        // placeholder (`body: null`) — never a sealed empty body, which would
        // require the vault to be unlocked and change the on-wire shape.
        const created = await transport.notes.createNote({ type: "note-type", body: null });
        noteId = created.note_id;
      }
      await transport.notes.updateMetadata(noteId, { type: "note-type", frontmatter });
      refetchNotes();
      setEditor({ mode: "closed" });
    } catch (err) {
      setError(messageFor(err, "Couldn't save the type."));
    }
  }

  async function deleteType(noteId: string) {
    setError(null);
    try {
      await transport.notes.delete(noteId);
      refetchNotes();
    } catch (err) {
      setError(messageFor(err, "Couldn't delete the type."));
    }
  }

  return (
    <Card
      elevation="flat"
      header={<span class="eyebrow-label">Note types</span>}
      data-testid="note-types-card"
    >
      <p class="font-sans text-caption text-fg-tertiary mb-5">
        Each type defines a frontmatter schema. The schema drives the drafting surface's typed form.
      </p>

      {/* ── Default for new notes ── */}
      <label class="flex flex-col gap-2 max-w-xs mb-6">
        <span class="eyebrow-label">Default for new notes</span>
        <select
          value={defaultType()}
          onChange={(e) => selectDefault(e.currentTarget.value)}
          class="bg-surface-2 border border-hairline-2 rounded-sm h-9 px-2 outline-none focus-ring text-fg font-mono text-ui transition-colors duration-fast ease-mondview hover:border-hairline-1 focus:border-accent"
          data-testid="note-types-default-select"
        >
          <For each={registry.userFacingTypes()}>
            {(schema) => <option value={schema.type}>{schema.type}</option>}
          </For>
        </select>
      </label>

      {/* ── Type cards ── */}
      <ul class="flex flex-col gap-3 list-none pl-0 m-0">
        <For each={registry.userFacingTypes()}>
          {(schema) => (
            <TypeCard
              schema={schema}
              isDefault={schema.type === defaultType()}
              onSetDefault={() => selectDefault(schema.type)}
              onEdit={() => {
                // Built-in → read-only view (the card itself shows fields);
                // custom → edit form. Either way the editor keys off typeId,
                // with the backing note id when there is one.
                setEditor({
                  mode: "edit",
                  noteId: noteIdFor(schema.type) ?? "",
                  typeId: schema.type,
                });
              }}
              onDelete={() => {
                const noteId = noteIdFor(schema.type);
                if (noteId) void deleteType(noteId);
              }}
            />
          )}
        </For>
      </ul>

      <button
        type="button"
        class="mt-4 inline-flex items-center gap-2 font-sans text-caption text-accent hover:underline bg-transparent border-none cursor-pointer focus-ring rounded-sm px-1 py-1"
        onClick={() => setEditor({ mode: "create" })}
        data-testid="note-types-add"
      >
        <span aria-hidden="true" class="i-iconoir-plus icon-sm" />
        Add a custom type
      </button>

      <Show when={error()}>
        {(msg) => (
          <p
            role="alert"
            class="font-sans text-caption text-danger pt-3"
            data-testid="note-types-error"
          >
            {msg()}
          </p>
        )}
      </Show>

      <Show when={editor().mode !== "closed"}>
        {(() => {
          const state = editor() as Exclude<EditorState, { mode: "closed" }>;
          const editingSchema = state.mode === "edit" ? registry.schemaFor(state.typeId) : null;
          const readOnly = editingSchema?.builtin ?? false;
          return (
            <TypeEditor
              schema={editingSchema}
              readOnly={readOnly}
              existingTypeIds={registry.userFacingTypes().map((s) => s.type)}
              onCancel={() => setEditor({ mode: "closed" })}
              onSave={(payload) =>
                void saveType({
                  ...payload,
                  existingNoteId: state.mode === "edit" ? state.noteId || undefined : undefined,
                })
              }
            />
          );
        })()}
      </Show>
    </Card>
  );
}

/* ─── A single type card ─── */

function TypeCard(props: {
  schema: FrontmatterSchema;
  isDefault: boolean;
  onSetDefault: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const builtin = () => props.schema.builtin ?? false;
  const required = () => props.schema.fields.filter((f) => f.required);
  const optional = () => props.schema.fields.filter((f) => !f.required);

  return (
    <li
      class="border border-hairline-2 rounded-md px-3 py-3 bg-surface-2"
      data-testid={`type-card-${props.schema.type}`}
    >
      <div class="flex items-center justify-between gap-3 mb-2">
        <span class="font-mono text-ui text-fg">{props.schema.type}</span>
        <div class="flex items-center gap-2">
          <Show when={props.isDefault}>
            <span class="font-sans text-caption text-fg-tertiary bg-surface border border-hairline-2 rounded px-1.5 py-0.5">
              default
            </span>
          </Show>
          <Show when={!props.isDefault}>
            <Button variant="ghost" size="sm" onClick={props.onSetDefault}>
              Set as default
            </Button>
          </Show>
          <Button variant="ghost" size="sm" onClick={props.onEdit}>
            {builtin() ? "View" : "Edit"}
          </Button>
          <Show when={!builtin()}>
            <Button
              variant="ghost"
              size="sm"
              onClick={props.onDelete}
              data-testid={`type-delete-${props.schema.type}`}
            >
              Delete
            </Button>
          </Show>
        </div>
      </div>
      <Show when={props.schema.description}>
        <p class="font-sans text-caption text-fg-secondary mb-2">{props.schema.description}</p>
      </Show>
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-caption">
        <span class="text-fg-tertiary">required</span>
        <span>type</span>
        <For each={required()}>{(f) => <span>{f.key}</span>}</For>
        <Show when={optional().length > 0}>
          <span class="text-fg-tertiary ml-2">optional</span>
          <For each={optional()}>{(f) => <span class="text-fg-tertiary">{f.key}</span>}</For>
        </Show>
      </div>
    </li>
  );
}

/* ─── The create/edit editor ─── */

function TypeEditor(props: {
  schema: FrontmatterSchema | null;
  readOnly: boolean;
  existingTypeIds: ReadonlyArray<string>;
  onCancel: () => void;
  onSave: (payload: {
    typeId: string;
    description: string;
    fields: ReadonlyArray<TypeFieldDraft>;
  }) => void;
}) {
  const [typeId, setTypeId] = createSignal(props.schema?.type ?? "");
  const [description, setDescription] = createSignal(props.schema?.description ?? "");
  const [fields, setFields] = createSignal<ReadonlyArray<TypeFieldDraft>>(
    props.schema ? draftsFromSchema(props.schema) : [],
  );
  const [validationError, setValidationError] = createSignal<string | null>(null);

  const isEditing = () => props.schema !== null;

  function addField() {
    setFields((prev) => [...prev, { name: "", kind: "text", required: false }]);
  }
  function removeField(i: number) {
    setFields((prev) => prev.filter((_, idx) => idx !== i));
  }
  function patchField(i: number, patch: Partial<TypeFieldDraft>) {
    setFields((prev) => prev.map((f, idx) => (idx === i ? { ...f, ...patch } : f)));
  }

  function commit() {
    setValidationError(null);
    const id = typeId().trim();
    if (!/^[a-z][a-z0-9-]*$/.test(id)) {
      setValidationError("Type id must be a lowercase token (letters, digits, hyphens).");
      return;
    }
    if (!isEditing() && props.existingTypeIds.includes(id)) {
      setValidationError(`A type "${id}" already exists.`);
      return;
    }
    const seen = new Set<string>();
    for (const f of fields()) {
      const name = f.name.trim();
      if (!/^[a-z][a-z0-9_]*$/i.test(name)) {
        setValidationError("Every field needs a valid name.");
        return;
      }
      if (seen.has(name)) {
        setValidationError(`Duplicate field name "${name}" — field names must be unique.`);
        return;
      }
      seen.add(name);
    }
    props.onSave({
      typeId: id,
      description: description().trim(),
      fields: fields().map((f) => ({
        ...f,
        name: f.name.trim(),
        values:
          f.kind === "enum"
            ? (f.values ?? []).map((v) => v.trim()).filter((v) => v.length > 0)
            : undefined,
      })),
    });
  }

  return (
    <div
      class="mt-5 border border-hairline-2 rounded-md p-4 bg-surface"
      data-testid="note-types-editor"
    >
      <div class="flex items-center justify-between mb-4">
        <span class="eyebrow-label">
          {props.readOnly ? "View type" : isEditing() ? "Edit type" : "New type"}
        </span>
        <Button variant="ghost" size="sm" onClick={props.onCancel}>
          Close
        </Button>
      </div>

      <div class="flex flex-col gap-4">
        <div class="flex flex-col gap-1.5 max-w-xs">
          <label for="note-types-editor-id" class="eyebrow-label">
            type_id
          </label>
          <Input
            id="note-types-editor-id"
            value={typeId()}
            onInput={(e) => setTypeId(e.currentTarget.value)}
            disabled={props.readOnly || isEditing()}
            class="font-mono"
            data-testid="note-types-editor-id"
          />
        </div>

        <div class="flex flex-col gap-1.5">
          <label for="note-types-editor-description" class="eyebrow-label">
            description
          </label>
          <Input
            id="note-types-editor-description"
            value={description()}
            onInput={(e) => setDescription(e.currentTarget.value)}
            disabled={props.readOnly}
            data-testid="note-types-editor-description"
          />
        </div>

        <div class="flex flex-col gap-2">
          <span class="eyebrow-label">fields</span>
          <For each={fields()}>
            {(field, i) => (
              <div class="flex flex-wrap items-center gap-2" data-testid="note-types-editor-field">
                <Input
                  value={field.name}
                  placeholder="name"
                  onInput={(e) => patchField(i(), { name: e.currentTarget.value })}
                  disabled={props.readOnly}
                  class="font-mono w-36"
                />
                <select
                  value={field.kind}
                  onChange={(e) =>
                    patchField(i(), { kind: e.currentTarget.value as FrontmatterFieldKind })
                  }
                  disabled={props.readOnly}
                  class="bg-surface-2 border border-hairline-2 rounded-sm h-9 px-2 outline-none focus-ring text-fg font-mono text-caption"
                >
                  <For each={FIELD_KINDS}>{(k) => <option value={k.kind}>{k.label}</option>}</For>
                </select>
                <label class="flex items-center gap-1 font-sans text-caption text-fg-secondary">
                  <input
                    type="checkbox"
                    checked={field.required}
                    onChange={(e) => patchField(i(), { required: e.currentTarget.checked })}
                    disabled={props.readOnly}
                  />
                  required
                </label>
                <Show when={field.kind === "enum"}>
                  <Input
                    value={(field.values ?? []).join(", ")}
                    placeholder="values, comma, separated"
                    onInput={(e) =>
                      patchField(i(), {
                        values: e.currentTarget.value
                          .split(",")
                          .map((v) => v.trim())
                          .filter((v) => v.length > 0),
                      })
                    }
                    disabled={props.readOnly}
                    class="flex-1 min-w-[12rem]"
                  />
                </Show>
                <Show when={!props.readOnly}>
                  <button
                    type="button"
                    class="text-fg-tertiary hover:text-danger bg-transparent border-none cursor-pointer p-1 focus-ring rounded-sm"
                    aria-label="Remove field"
                    onClick={() => removeField(i())}
                  >
                    <span aria-hidden="true" class="i-iconoir-x icon-sm" />
                  </button>
                </Show>
              </div>
            )}
          </For>
          <Show when={!props.readOnly}>
            <button
              type="button"
              class="self-start font-sans text-caption text-accent hover:underline bg-transparent border-none cursor-pointer focus-ring rounded-sm px-1 py-1"
              onClick={addField}
              data-testid="note-types-editor-add-field"
            >
              + Add a field
            </button>
          </Show>
        </div>

        <Show when={validationError()}>
          {(msg) => (
            <p role="alert" class="font-sans text-caption text-danger">
              {msg()}
            </p>
          )}
        </Show>

        <Show when={!props.readOnly}>
          <div class="flex items-center gap-3 pt-1">
            <Button
              variant="secondary"
              size="sm"
              onClick={commit}
              data-testid="note-types-editor-save"
            >
              {isEditing() ? "Save changes" : "Create type"}
            </Button>
          </div>
        </Show>
      </div>
    </div>
  );
}

function messageFor(err: unknown, fallback: string): string {
  if (err instanceof ApiErrorResponse) return err.message || fallback;
  if (err instanceof Error) return err.message || fallback;
  return fallback;
}
