import { createMemo, For, Show } from "solid-js";
import {
  buildRefOptions,
  type FieldRowIssue,
  SchemaFieldRow,
} from "@/components/notes/frontmatter-fields";
import { FormInput, FormRow, FormSelect } from "@/components/primitives/FormRow";
import { RightPane } from "@/components/primitives/RightPane";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import type { SchemaIssue } from "@/lib/notes/frontmatter-validate";
import { createTypeRegistry } from "@/lib/notes/registry";
import { applyTypeChange, type FrontmatterField } from "@/lib/notes/schemas";

/**
 * Frontmatter editor for the review surface — the "Edit" affordance beside
 * Auto-normalise. Rendered inside the shell's right peel drawer (portal'd by
 * the review editor panel, like the note/composer panes). Shows the proposed
 * type and each schema field, surfacing the live validation issue inline so the
 * reviewer can fix a hard violation in place. Reuses the drafting field
 * controls so values render/coerce identically.
 *
 * The type is editable, and that is the whole point. A proposal can arrive
 * carrying a type no schema knows — an agent proposing `type: composer` — which
 * is a hard violation whose only repair IS changing the type. While this row
 * was read-only, an unknown type also meant no fields to show, so the rail
 * offered a locked box and nothing else, and the reviewer's only moves were
 * accept-anyway or discard.
 */
export function ReviewFrontmatterRail(props: {
  type: string;
  frontmatter: Frontmatter;
  /** Where the note would land. `null` for an edit, whose target decides. */
  path: string | null;
  issues: ReadonlyArray<SchemaIssue>;
  onChange: (next: { type: string; frontmatter: Frontmatter }) => void;
  /** Retarget before accepting. Absent for an edit. */
  onPathChange?: (next: string) => void;
  onClose: () => void;
}) {
  const types = createTypeRegistry();
  const fields = createMemo<ReadonlyArray<FrontmatterField>>(
    () => types.schemaFor(props.type)?.fields ?? [],
  );
  // The proposal's own type is always offered, even when the registry does not
  // know it: otherwise the select would silently show something the proposal
  // does not say, and the reviewer could not see what they are repairing.
  const typeOptions = createMemo<ReadonlyArray<string>>(() => {
    const ids = types.userFacingTypes().map((s) => s.type);
    return ids.includes(props.type) ? ids : [props.type, ...ids];
  });
  const setField = (key: string, value: FrontmatterValue) =>
    props.onChange({
      type: props.type,
      frontmatter: { ...props.frontmatter, [key]: value },
    });

  /** Retype, folding fields the new schema does not declare into `_legacy`
   *  rather than dropping them — the same carry-over the drafting pane uses,
   *  so nothing the agent proposed is ever destroyed by a repair. */
  function switchType(next: string) {
    if (next === props.type) return;
    const nextSchema = types.schemaFor(next);
    const frontmatter = nextSchema
      ? applyTypeChange(props.frontmatter, nextSchema).frontmatter
      : props.frontmatter;
    props.onChange({ type: next, frontmatter });
  }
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
      {/* Where it lands, shown before the schema fields because it is the
          first thing a reviewer has to judge: a correct note in the wrong
          folder is still wrong. Editable, because the alternative was
          accept-where-it-landed or reject and ask the agent again. */}
      <Show when={props.onPathChange}>
        {(onPathChange) => (
          <FormRow label="destination">
            <FormInput
              bare
              mono
              value={props.path ?? ""}
              placeholder="Untitled at the vault root"
              onInput={(e) => onPathChange()(e.currentTarget.value)}
              data-testid="review-field-path"
            />
          </FormRow>
        )}
      </Show>
      <FormRow label="type" required>
        <FormSelect
          bare
          value={props.type}
          options={[...typeOptions()]}
          onChange={switchType}
          data-testid="review-field-type"
        />
      </FormRow>
      {/* An unknown type is reported against `type`, so the row that repairs it
          is the row that shows the problem. Same markup as SchemaFieldRow's
          inline issue. */}
      <Show when={railIssue("type")}>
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
