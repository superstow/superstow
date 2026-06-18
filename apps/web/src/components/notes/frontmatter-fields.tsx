import { type JSX, Show } from "solid-js";
import {
  FormInput,
  FormRow,
  FormSelect,
  type FormSelectOption,
} from "@/components/primitives/FormRow";
import type { FrontmatterValue, NoteMetadata } from "@/lib/api/types";
import { noteDisplayName } from "@/lib/notes/display-name";
import { coerceFieldValue, displayFieldValue, type FrontmatterField } from "@/lib/notes/schemas";

/** Resolve the selectable options for a `ref` field's target type (e.g. the
 *  list of project notes as {value: note_id, label: name}). */
export type RefOptionsResolver = (
  refType: string,
) => ReadonlyArray<{ value: string; label: string }>;

/** Build a ref-options resolver over a notes list: for a target type, the live
 *  (non-deleted) notes of that type as {value: note_id, label: display name}. */
export function buildRefOptions(notes: ReadonlyArray<NoteMetadata>): RefOptionsResolver {
  return (refType) =>
    notes
      .filter((n) => n.type === refType && n.deleted_at === null)
      .map((n) => ({ value: n.note_id, label: noteDisplayName(n) }));
}

/** Inline issue/warning to render under a field row. The caller decides tone
 *  and testid so drafting (advisory amber) and review (severity-coloured) can
 *  share the row without coupling their presentation. */
export type FieldRowIssue = {
  readonly message: string;
  readonly tone: "danger" | "warning";
  readonly testId: string;
};

/**
 * A labelled schema field (label + control) with an optional inline issue
 * beneath it. Shared by the drafting right-pane and the review frontmatter rail.
 */
export function SchemaFieldRow(props: {
  field: FrontmatterField;
  value: FrontmatterValue | undefined;
  required?: boolean;
  onChange: (v: FrontmatterValue) => void;
  issue?: FieldRowIssue;
  refOptions?: RefOptionsResolver;
}): JSX.Element {
  return (
    <>
      <FormRow label={props.field.label} required={props.required}>
        <FieldControl
          field={props.field}
          value={props.value}
          onChange={props.onChange}
          refOptions={props.refOptions}
        />
      </FormRow>
      <Show when={props.issue}>
        {(iss) => (
          <p
            class="px-3 pb-1 -mt-1 font-sans text-caption"
            classList={{
              "text-danger": iss().tone === "danger",
              "text-warning": iss().tone === "warning",
            }}
            data-testid={iss().testId}
          >
            {iss().message}
          </p>
        )}
      </Show>
    </>
  );
}

/**
 * Schema-field input control, dispatching on the field's kind. Shared by the
 * drafting right-pane and the review-editor frontmatter rail so both render and
 * coerce values identically. `enum`/`boolean` render a select; everything else
 * an input typed by `inputTypeFor`. Tags take comma-separated text.
 */
export function FieldControl(props: {
  field: FrontmatterField;
  value: FrontmatterValue | undefined;
  onChange: (v: FrontmatterValue) => void;
  refOptions?: RefOptionsResolver;
}): JSX.Element {
  const display = () => displayFieldValue(props.value);
  const isSelect = () =>
    props.field.kind === "enum" || props.field.kind === "boolean" || props.field.kind === "ref";

  // Options for the select kinds. `ref` resolves real notes of its target type
  // (id → name), with a leading "unfiled" empty choice.
  const selectOptions = (): ReadonlyArray<FormSelectOption> => {
    if (props.field.kind === "boolean") return ["", "true", "false"];
    if (props.field.kind === "ref") {
      const refs =
        props.field.refType && props.refOptions ? props.refOptions(props.field.refType) : [];
      // If the stored value isn't among the options (target deleted, or notes
      // not yet loaded), surface it as a foreign option rather than letting the
      // native <select> snap to the first entry and silently clobber the id.
      const current = typeof props.value === "string" ? props.value : "";
      const foreign =
        current !== "" && !refs.some((o) => o.value === current)
          ? [{ value: current, label: `${current} (unavailable)` }]
          : [];
      return [{ value: "", label: "— unfiled —" }, ...foreign, ...refs];
    }
    return ["", ...(props.field.options ?? [])];
  };

  return (
    <Show
      when={isSelect()}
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
        options={selectOptions()}
        onChange={(v) => props.onChange(coerceFieldValue(props.field, v))}
        data-testid={`field-${props.field.key}`}
      />
    </Show>
  );
}

export function inputTypeFor(kind: FrontmatterField["kind"]): string {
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
