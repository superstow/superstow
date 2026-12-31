import { For, Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import { Button, LinkButton } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { NoteMetadata } from "@/lib/api/types";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import { noteHref } from "@/lib/routes";
import { ProposalPath } from "./ProposalPath";

type Props = {
  /** The note an agent filed. */
  agents: NoteMetadata;
  /** The person's private notes at the same path. */
  mine: ReadonlyArray<NoteMetadata>;
  /** The bridge that filed it, by the label it was approved under. */
  pairingLabel: string;
  busy?: boolean;
  /** Move the agent's note to the trash. */
  onRemove: () => void;
};

/**
 * An agent filed a note where the person has a private one. Both stay as they are,
 * and neither is renamed for them: the agent would see its note move, and learn
 * that something was there. Laid out like the other cards of the queue.
 */
export function SameNameCard(props: Props) {
  const several = () => props.mine.length > 1;
  return (
    <Card elevation="flat" padding="md" class="gap-3" data-testid="same-name-card">
      <div class="flex items-center justify-between gap-3">
        <Badge data-badge="same-name">two notes, one name</Badge>
        <span
          class="font-sans text-caption text-fg-tertiary tabular-nums"
          title={shortDate(props.agents.created_at)}
        >
          {relativeTime(props.agents.created_at)}
        </span>
      </div>

      <p class="m-0 font-sans text-body text-fg-secondary">
        <Show
          when={several()}
          fallback="An agent added a note with the same name as a private note of yours. Your note is unchanged and still private, and agents are not told about it. Open either one to rename it, or remove the agent's."
        >
          An agent added a note with the same name as {props.mine.length} private notes of yours.
          Your notes are unchanged and still private, and agents are not told about them. Open any
          of them to rename it, or remove the agent's.
        </Show>
      </p>

      <div class="flex items-center gap-2 flex-wrap font-mono text-caption text-fg-tertiary">
        <span class="i-iconoir-arrow-up-right icon-xs" aria-hidden="true" />
        <span>from</span>
        <span class="text-fg-secondary">{props.pairingLabel}</span>
        <span aria-hidden="true">·</span>
        <span>at</span>
        <span class="text-fg-secondary truncate">
          <ProposalPath text={props.agents.path ?? ""} />
        </span>
      </div>

      <div class="flex flex-wrap justify-end gap-2 pt-2 border-t border-hairline-3">
        <Button variant="secondary" size="sm" disabled={props.busy} onClick={props.onRemove}>
          Remove the agent's
        </Button>
        <LinkButton variant="secondary" size="sm" href={noteHref(props.agents.note_id)}>
          Open the agent's
        </LinkButton>
        <For each={props.mine}>
          {(note, i) => (
            <LinkButton variant="secondary" size="sm" href={noteHref(note.note_id)}>
              {several() ? `Open yours (${i() + 1})` : "Open yours"}
            </LinkButton>
          )}
        </For>
      </div>
    </Card>
  );
}
