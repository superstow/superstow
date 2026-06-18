import { createMemo, For, Show } from "solid-js";
import { FieldControl } from "@/components/notes/frontmatter-fields";
import { FormInput, FormRow } from "@/components/primitives/FormRow";
import { RightPane } from "@/components/primitives/RightPane";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import type { SchemaIssue } from "@/lib/notes/frontmatter-validate";
import { createTypeRegistry } from "@/lib/notes/registry";
import type { FrontmatterField } from "@/lib/notes/schemas";

/**
 * Compact frontmatter editor for the review surface — the "Edit" affordance
 * beside Auto-normalise. Renders the proposed type (read-only; an accept doesn't
 * re-type) and each schema field, surfacing the live validation issue inline so
 * the reviewer can fix a hard violation in place. Reuses the drafting field
 * controls so values render/coerce identically.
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
  const issueFor = (key: string): SchemaIssue | undefined =>
    props.issues.find((i) => i.key === key);
  const setField = (key: string, value: FrontmatterValue) =>
    props.onChange({ ...props.frontmatter, [key]: value });

  return (
    <RightPane label="Frontmatter" onCollapse={props.onClose}>
      <FormRow label="type" locked>
        <FormInput mono locked value={props.type} readOnly />
      </FormRow>
      <For each={fields()}>
        {(field) => (
          <>
            <FormRow label={field.label} required={field.required}>
              <FieldControl
                field={field}
                value={props.frontmatter[field.key]}
                onChange={(v) => setField(field.key, v)}
              />
            </FormRow>
            <Show when={issueFor(field.key)}>
              {(iss) => (
                <p
                  class="px-3 pb-1 -mt-1 font-sans text-caption"
                  classList={{
                    "text-danger": iss().severity === "hard",
                    "text-warning": iss().severity === "soft",
                  }}
                  data-testid={`review-field-issue-${field.key}`}
                >
                  {iss().message}
                </p>
              )}
            </Show>
          </>
        )}
      </For>
    </RightPane>
  );
}
