import { createEffect, createMemo, createSignal, For, type JSX, Show } from "solid-js";
import { FormDisclosure } from "@/components/primitives/FormDisclosure";
import { FormInput, FormRow, FormSelect } from "@/components/primitives/FormRow";
import { RightPane } from "@/components/primitives/RightPane";
import type { Frontmatter, FrontmatterValue, NoteType } from "@/lib/api/types";
import {
  coerceFieldValue,
  displayFieldValue,
  type FrontmatterField,
  NOTE_TYPES,
  SCHEMAS,
} from "@/lib/notes/schemas";

type Props = {
  type: NoteType;
  frontmatter: Frontmatter;
  /** Persist a field edit or a type switch. */
  onChange: (next: { type: NoteType; frontmatter: Frontmatter }) => void;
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
 * Composer notes have their own pane (ComposerRightPane); this renders the
 * four user-facing types.
 */
export function NoteRightPane(props: Props) {
  const schema = () =>
    props.type === "composer" ? null : SCHEMAS[props.type as Exclude<NoteType, "composer">];

  const requiredFields = createMemo<ReadonlyArray<FrontmatterField>>(
    () => schema()?.fields.filter((f) => f.required) ?? [],
  );
  const optionalFields = createMemo<ReadonlyArray<FrontmatterField>>(
    () => schema()?.fields.filter((f) => !f.required) ?? [],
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

  function switchType(next: NoteType) {
    if (next === props.type) return;
    props.onChange({ type: next, frontmatter: props.frontmatter });
  }

  return (
    <RightPane label="Frontmatter" onCollapse={props.onClose}>
      {/* ── type discriminator ── */}
      <Show
        when={props.type === "decision"}
        fallback={
          <FormRow label="type" locked>
            <FormInput mono locked value={props.type} readOnly />
          </FormRow>
        }
      >
        <FormRow label="type" required>
          <FormSelect
            value={props.type}
            options={[...NOTE_TYPES]}
            onChange={(v) => switchType(v as NoteType)}
            data-testid="field-type"
          />
        </FormRow>
      </Show>

      {/* ── required fields ── */}
      <For each={requiredFields()}>
        {(field) => (
          <FormRow label={field.label} required>
            <FieldControl
              field={field}
              value={props.frontmatter[field.key]}
              onChange={(v) => setField(field.key, v)}
            />
          </FormRow>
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
              <FormRow label={field.label}>
                <FieldControl
                  field={field}
                  value={props.frontmatter[field.key]}
                  onChange={(v) => setField(field.key, v)}
                />
              </FormRow>
            )}
          </For>
        </FormDisclosure>
      </Show>
    </RightPane>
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
      when={props.field.kind === "enum"}
      fallback={
        <FormInput
          type={props.field.kind === "date" ? "date" : "text"}
          mono={props.field.kind === "date"}
          value={display()}
          placeholder={props.field.kind === "tags" ? "comma, separated" : props.field.placeholder}
          onInput={(e) => props.onChange(coerceFieldValue(props.field, e.currentTarget.value))}
          data-testid={`field-${props.field.key}`}
        />
      }
    >
      <FormSelect
        value={display()}
        options={["", ...(props.field.options ?? [])]}
        onChange={(v) => props.onChange(coerceFieldValue(props.field, v))}
        data-testid={`field-${props.field.key}`}
      />
    </Show>
  );
}
