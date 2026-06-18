import { type JSX, Show } from "solid-js";
import { FormInput, FormRow, FormSelect } from "@/components/primitives/FormRow";
import type { FrontmatterValue } from "@/lib/api/types";
import { coerceFieldValue, displayFieldValue, type FrontmatterField } from "@/lib/notes/schemas";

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
}): JSX.Element {
  return (
    <>
      <FormRow label={props.field.label} required={props.required}>
        <FieldControl field={props.field} value={props.value} onChange={props.onChange} />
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
