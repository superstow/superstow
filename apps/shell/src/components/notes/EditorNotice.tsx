import { children, type JSX, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";

/** Every line of a notice reads as the note's own text does. */
const NOTICE_TEXT = "font-sans text-body text-fg";

type EditorNoticeProps = {
  /** danger when the last changes cannot be saved; warning while they wait
   *  on the person or the connection. */
  readonly tone: "danger" | "warning";
  /** Tests and agents find the notice by this. */
  readonly testId?: string;
  /** Lead with a warning mark, for the notice that asks for a choice. */
  readonly icon?: boolean;
  /** What happened, as one line. */
  readonly children: JSX.Element;
  /** A second line under the first, shown while it is set. */
  readonly detail?: string | null;
  /** The buttons that answer it, in a row under the text. */
  readonly actions?: JSX.Element;
};

/**
 * A card over a note's text, in the editor, saying that its last changes are
 * not saved or are at risk, and what can be done about it.
 */
export function EditorNotice(props: EditorNoticeProps) {
  const actions = children(() => props.actions);
  return (
    <Card elevation="flat" tone={props.tone} padding="sm" class="mb-6" data-testid={props.testId}>
      <div class="flex items-start gap-3">
        <Show when={props.icon}>
          <span aria-hidden="true" class="i-iconoir-warning-triangle icon-lg text-danger mt-0.5" />
        </Show>
        <div class="flex flex-col gap-2 min-w-0 flex-1">
          <p class={NOTICE_TEXT}>{props.children}</p>
          <Show when={props.detail}>{(detail) => <p class={NOTICE_TEXT}>{detail()}</p>}</Show>
          <Show when={actions.toArray().length > 0}>
            <div class="flex items-center gap-2 self-start">{actions()}</div>
          </Show>
        </div>
      </div>
    </Card>
  );
}
