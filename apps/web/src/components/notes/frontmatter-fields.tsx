import { type JSX, Show } from "solid-js";
import { FormInput, FormSelect } from "@/components/primitives/FormRow";
import type { FrontmatterValue } from "@/lib/api/types";
import { coerceFieldValue, displayFieldValue, type FrontmatterField } from "@/lib/notes/schemas";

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
