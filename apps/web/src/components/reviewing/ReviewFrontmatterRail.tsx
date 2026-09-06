import { createMemo, For } from "solid-js";
import {
  buildRefOptions,
  type FieldRowIssue,
  SchemaFieldRow,
} from "@/components/notes/frontmatter-fields";
import { FormInput, FormRow } from "@/components/primitives/FormRow";
import { RightPane } from "@/components/primitives/RightPane";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import type { SchemaIssue } from "@/lib/notes/frontmatter-validate";
import { createTypeRegistry } from "@/lib/notes/registry";
import type { FrontmatterField } from "@/lib/notes/schemas";

/**
 * Frontmatter editor for the review surface — the "Edit" affordance beside
 * Auto-normalise. Rendered inside the shell's right peel drawer (portal'd by
 * the review editor panel, like the note/composer panes). Shows the proposed
 * type (read-only; an accept doesn't re-type) and each schema field, surfacing
 * the live validation issue inline so the reviewer can fix a hard violation in
 * place. Reuses the drafting field controls so values render/coerce identically.
 */
export function ReviewFrontmatterRail(props: {
  type: string;
  frontmatter: Frontmatter;
  issues: ReadonlyArray<SchemaIssue>;
  onChange: (next: Frontmatter) => void;
  onClose: () => void;
}) {
  const types = createTypeRegistry();
  const fields = createMemo<ReadonlyArray<FrontmatterField>>(
    () => types.schemaFor(props.type)?.fields ?? [],
  );
  const setField = (key: string, value: FrontmatterValue) =>
    props.onChange({ ...props.frontmatter, [key]: value });
  const refOptions = createMemo(() => buildRefOptions(types.notes()));
  // Review issues are severity-coloured (hard blocks accept).
  const railIssue = (key: string): FieldRowIssue | undefined => {
    const iss = props.issues.find((i) => i.key === key);
    return iss
      ? {
          message: iss.message,
          tone: iss.severity === "hard" ? "danger" : "warning",
          testId: `review-field-issue-${key}`,
        }
      : undefined;
  };

  return (
    <RightPane label="Frontmatter" onCollapse={props.onClose}>
      <FormRow label="type" locked>
        <FormInput mono locked value={props.type} readOnly />
      </FormRow>
      <For each={fields()}>
        {(field) => (
          <SchemaFieldRow
            field={field}
            value={props.frontmatter[field.key]}
            required={field.required}
            issue={railIssue(field.key)}
            refOptions={refOptions()}
            onChange={(v) => setField(field.key, v)}
          />
        )}
      </For>
    </RightPane>
  );
}
