import { createEffect, createMemo, createSignal, For, type JSX, Show } from "solid-js";
import { FormDisclosure } from "@/components/primitives/FormDisclosure";
import { FormInput, FormRow, FormSelect } from "@/components/primitives/FormRow";
import { RightPane } from "@/components/primitives/RightPane";
import { type Frontmatter, type FrontmatterValue, isSystemNoteType } from "@/lib/api/types";
import { type FieldWarning, validateFrontmatter } from "@/lib/notes/frontmatter-validate";
import { createTypeRegistry } from "@/lib/notes/registry";
import {
  applyTypeChange,
  coerceFieldValue,
  displayFieldValue,
  type FrontmatterField,
  type FrontmatterSchema,
  readLegacy,
} from "@/lib/notes/schemas";

type Props = {
  type: string;
  frontmatter: Frontmatter;
  /** Persist a field edit or a type switch. */
  onChange: (next: { type: string; frontmatter: Frontmatter }) => void;
  /** Collapse the pane (the toolbar's show-details button reopens it). */
  onClose: () => void;
};

function fieldHasValue(v: FrontmatterValue | undefined): boolean {
  if (v === null || v === undefined) return false;
  if (Array.isArray(v)) return v.length > 0;
  return String(v).length > 0;
}

/**
 * Right-pane frontmatter form. The `type` discriminator and the schema's
 * required fields are always visible; optional fields collapse under an
 * "N optional fields" disclosure that auto-expands when any of them already
 * carries a value, then stays under the user's control.
 *
 * The active schema is resolved from the runtime type registry, so the form
 * renders user-defined types as readily as the four built-ins. Validation is
 * advisory: warnings surface inline and as a count; saves always proceed.
 *
 * Composer notes have their own pane (ComposerRightPane); system types never
 * appear in the type picker.
 */
export function NoteRightPane(props: Props) {
  const types = createTypeRegistry();

  const schema = (): FrontmatterSchema | null => types.schemaFor(props.type);

  // The type picker lists every user-facing type. The current type is always
  // included even if it's unknown to the registry (so a note with a deleted
  // custom type can still be re-typed).
  const typeOptions = createMemo<ReadonlyArray<string>>(() => {
    const ids = types.userFacingTypes().map((s) => s.type);
    return ids.includes(props.type) || isSystemNoteType(props.type) ? ids : [props.type, ...ids];
  });

  const requiredFields = createMemo<ReadonlyArray<FrontmatterField>>(
    () => schema()?.fields.filter((f) => f.required) ?? [],
  );
  const optionalFields = createMemo<ReadonlyArray<FrontmatterField>>(
    () => schema()?.fields.filter((f) => !f.required) ?? [],
  );

  const warnings = createMemo<ReadonlyArray<FieldWarning>>(() => {
    const s = schema();
    return s ? validateFrontmatter(props.frontmatter, s) : [];
  });
  const warningFor = (key: string): FieldWarning | undefined =>
    warnings().find((w) => w.key === key);

  const legacyKeys = createMemo<ReadonlyArray<string>>(() =>
    Object.keys(readLegacy(props.frontmatter)),
  );

  const optionalHasValue = createMemo(() =>
    optionalFields().some((f) => fieldHasValue(props.frontmatter[f.key])),
  );

  // User-controlled disclosure state, auto-opened the first time any optional
  // field carries a value (e.g. once async metadata loads). The effect only
  // forces it *open*, so a manual collapse sticks until values change again.
  const [optionalOpen, setOptionalOpen] = createSignal(false);
  createEffect(() => {
    if (optionalHasValue()) setOptionalOpen(true);
  });

  function setField(key: string, value: FrontmatterValue) {
    props.onChange({ type: props.type, frontmatter: { ...props.frontmatter, [key]: value } });
  }

  function switchType(next: string) {
    if (next === props.type) return;
    const nextSchema = types.schemaFor(next);
    // Fold fields the new schema doesn't declare into `_legacy` rather than
    // dropping them. An unknown target schema can't compute orphans, so the
    // frontmatter passes through untouched (nothing is ever destroyed).
    const frontmatter = nextSchema
      ? applyTypeChange(props.frontmatter, nextSchema).frontmatter
      : props.frontmatter;
    props.onChange({ type: next, frontmatter });
  }

  return (
    <RightPane label="Frontmatter" onCollapse={props.onClose}>
      {/* ── type discriminator ── */}
      <Show
        when={typeOptions().length > 1}
        fallback={
          <FormRow label="type" locked>
            <FormInput mono locked value={props.type} readOnly />
          </FormRow>
        }
      >
        <FormRow label="type" required>
          <FormSelect
            value={props.type}
            options={[...typeOptions()]}
            onChange={(v) => switchType(v)}
            data-testid="field-type"
          />
        </FormRow>
      </Show>

      {/* ── required fields ── */}
      <For each={requiredFields()}>
        {(field) => (
          <FieldRow
            field={field}
            value={props.frontmatter[field.key]}
            warning={warningFor(field.key)}
            required
            onChange={(v) => setField(field.key, v)}
          />
        )}
      </For>

      {/* ── optional fields under disclosure ── */}
      <Show when={optionalFields().length > 0}>
        <FormDisclosure
          label={`${optionalFields().length} optional ${optionalFields().length === 1 ? "field" : "fields"}`}
          open={optionalOpen()}
          onToggle={() => setOptionalOpen((o) => !o)}
        >
          <For each={optionalFields()}>
            {(field) => (
              <FieldRow
                field={field}
                value={props.frontmatter[field.key]}
                warning={warningFor(field.key)}
                onChange={(v) => setField(field.key, v)}
              />
            )}
          </For>
        </FormDisclosure>
      </Show>

      {/* ── legacy fields from a previous type ── */}
      <Show when={legacyKeys().length > 0}>
        <p
          class="px-3 py-2 font-sans text-caption text-warning"
          data-testid="frontmatter-legacy-warning"
        >
          {legacyKeys().length} legacy {legacyKeys().length === 1 ? "field" : "fields"} from a
          previous type: {legacyKeys().join(", ")}.
        </p>
      </Show>

      {/* ── warning summary ── */}
      <Show when={warnings().length > 0}>
        <p
          class="px-3 py-2 font-sans text-caption text-warning"
          aria-live="polite"
          data-testid="frontmatter-warning-count"
        >
          {warnings().length} {warnings().length === 1 ? "warning" : "warnings"}
        </p>
      </Show>
    </RightPane>
  );
}

/* ─── A labelled field row with an inline warning ─── */

function FieldRow(props: {
  field: FrontmatterField;
  value: FrontmatterValue | undefined;
  warning: FieldWarning | undefined;
  required?: boolean;
  onChange: (v: FrontmatterValue) => void;
}): JSX.Element {
  return (
    <>
      <FormRow label={props.field.label} required={props.required}>
        <FieldControl field={props.field} value={props.value} onChange={props.onChange} />
      </FormRow>
      <Show when={props.warning}>
        {(w) => (
          <p
            class="px-3 pb-1 -mt-1 font-sans text-caption text-warning"
            data-testid={`field-warning-${props.field.key}`}
          >
            {w().message}
          </p>
        )}
      </Show>
    </>
  );
}

/* ─── Field control: dispatches on the schema field's kind ─── */

function FieldControl(props: {
  field: FrontmatterField;
  value: FrontmatterValue | undefined;
  onChange: (v: FrontmatterValue) => void;
}): JSX.Element {
  const display = () => displayFieldValue(props.value);

  return (
    <Show
      when={props.field.kind === "enum" || props.field.kind === "boolean"}
      fallback={
        <FormInput
          type={inputTypeFor(props.field.kind)}
          mono={props.field.kind === "date" || props.field.kind === "datetime"}
          value={display()}
          placeholder={props.field.kind === "tags" ? "comma, separated" : props.field.placeholder}
          onInput={(e) => props.onChange(coerceFieldValue(props.field, e.currentTarget.value))}
          data-testid={`field-${props.field.key}`}
        />
      }
    >
      <FormSelect
        value={display()}
        options={
          props.field.kind === "boolean"
            ? ["", "true", "false"]
            : ["", ...(props.field.options ?? [])]
        }
        onChange={(v) => props.onChange(coerceFieldValue(props.field, v))}
        data-testid={`field-${props.field.key}`}
      />
    </Show>
  );
}

function inputTypeFor(kind: FrontmatterField["kind"]): string {
  switch (kind) {
    case "date":
      return "date";
    case "datetime":
      return "datetime-local";
    case "integer":
      return "number";
    default:
      return "text";
  }
}
