import { children, type JSX, Show } from "solid-js";
import { Card } from "@/components/primitives/Card";

type PaperNoticeProps = {
  /** danger when the note could not be read; warning when it is not there. */
  readonly tone: "danger" | "warning";
  /** What is wrong, as the card's heading. */
  readonly title: string;
  /** What it means or what to do. */
  readonly children: JSX.Element;
  /** One button that answers it, at its own width under the text. */
  readonly action?: JSX.Element;
};

/** A card a note's page shows in place of the note, when there is none to show. */
export function PaperNotice(props: PaperNoticeProps) {
  const action = children(() => props.action);
  return (
    <Card elevation="flat" tone={props.tone} padding="md">
      <h2 class="font-serif text-h3 text-fg">{props.title}</h2>
      <p class="font-sans text-body text-fg-secondary mt-2">{props.children}</p>
      <Show when={action.toArray().length > 0}>
        <div class="mt-4 self-start">{action()}</div>
      </Show>
    </Card>
  );
}
