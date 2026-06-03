import { FormInput, FormRow, FormSelect } from "@/components/primitives/FormRow";
import { RightPane } from "@/components/primitives/RightPane";
import { WRAPPER_FORMATS, type WrapperFormat } from "@/lib/editor/wrapper-format";

type Props = {
  targetModel: string;
  wrapperFormat: WrapperFormat;
  contextWindow: number;
  tokenBudgetWarnAt: number;
  tags: ReadonlyArray<string>;
  onWrapperFormatChange: (format: WrapperFormat) => void;
  onTargetModelChange: (value: string) => void;
  onContextWindowChange: (value: string) => void;
  onWarnAtChange: (value: string) => void;
  /** Comma-separated tag input — same convention as the note right pane. */
  onTagsChange: (value: string) => void;
  onClose: () => void;
};

/**
 * Right-pane form for a composer note. The five composer-schema fields —
 * `target_model`, `wrapper_format`, `context_window`,
 * `token_budget_warn_at`, `tags` — with `type` locked to `composer`. No
 * invented fields. Mirrors `NoteRightPane`; tags edit via a
 * comma-separated input for consistency with the note form.
 */
export function ComposerRightPane(props: Props) {
  return (
    <RightPane label="Composer" onCollapse={props.onClose}>
      <FormRow label="type" locked>
        <FormInput mono locked value="composer" readOnly />
      </FormRow>

      <FormRow label="target_model">
        <FormInput
          value={props.targetModel}
          placeholder="free-form label"
          onChange={(e) => props.onTargetModelChange(e.currentTarget.value)}
          data-testid="composer-field-target-model"
        />
      </FormRow>

      <FormRow label="wrapper_format">
        <FormSelect
          value={props.wrapperFormat}
          options={[...WRAPPER_FORMATS]}
          onChange={(v) => props.onWrapperFormatChange(v as WrapperFormat)}
          data-testid="composer-field-wrapper-format"
        />
      </FormRow>

      <FormRow label="context_window">
        <FormInput
          mono
          value={String(props.contextWindow)}
          inputmode="numeric"
          onChange={(e) => props.onContextWindowChange(e.currentTarget.value)}
          data-testid="composer-field-context-window"
        />
      </FormRow>

      <FormRow label="token_budget_warn_at">
        <FormInput
          mono
          value={String(props.tokenBudgetWarnAt)}
          inputmode="numeric"
          onChange={(e) => props.onWarnAtChange(e.currentTarget.value)}
          data-testid="composer-field-warn-at"
        />
      </FormRow>

      <FormRow label="tags">
        <FormInput
          value={props.tags.join(", ")}
          placeholder="comma, separated"
          onChange={(e) => props.onTagsChange(e.currentTarget.value)}
          data-testid="composer-field-tags"
        />
      </FormRow>
    </RightPane>
  );
}
