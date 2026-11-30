import { createUniqueId, Show } from "solid-js";
import { FrontmatterHelp } from "@/components/notes/FrontmatterHelp";
import { FrontmatterYamlField } from "@/components/notes/FrontmatterYamlField";
import type { LinkSuggestSource } from "@/components/notes/LinkSuggest";
import { FormInput, FormRow } from "@/components/primitives/FormRow";
import { RightPane } from "@/components/primitives/RightPane";
import type { Frontmatter } from "@/lib/api/types";

/**
 * Frontmatter editor for the review surface. Rendered inside the shell's right
 * column (portal'd by the review editor panel, like the note pane). Shows
 * where the note would land and the proposed frontmatter as plain YAML, the
 * same field the note drawer uses, so the reviewer can change either before
 * accepting.
 */
export function ReviewFrontmatterRail(props: {
  frontmatter: Frontmatter;
  /** Where the note would land. `null` for an edit, whose target decides. */
  path: string | null;
  /** Shown while the destination is blank: where Accept would file it. */
  placeholder?: string;
  onChange: (next: Frontmatter) => void;
  /** Retarget before accepting. Absent for an edit. */
  onPathChange?: (next: string) => void;
  /** The notes a link typed in the YAML can name. */
  links?: LinkSuggestSource;
}) {
  const pathId = `review-path-${createUniqueId()}`;
  return (
    <RightPane label="Frontmatter" info={<FrontmatterHelp />}>
      {/* Where it lands, shown first because it is the first thing a reviewer
          has to judge: a correct note in the wrong folder is still wrong.
          Editable, because the alternative was accept-where-it-landed or
          reject and ask the agent again. */}
      <Show when={props.onPathChange}>
        {(onPathChange) => (
          <FormRow label="destination" for={pathId}>
            <FormInput
              id={pathId}
              value={props.path ?? ""}
              placeholder={props.placeholder ?? "Untitled at the vault root"}
              onInput={(e) => onPathChange()(e.currentTarget.value)}
              data-testid="review-field-path"
            />
          </FormRow>
        )}
      </Show>
      <FrontmatterYamlField
        frontmatter={props.frontmatter}
        onChange={props.onChange}
        links={props.links}
        data-testid="review-frontmatter-yaml"
      />
    </RightPane>
  );
}
