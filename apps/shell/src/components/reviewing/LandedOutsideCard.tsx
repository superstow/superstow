import { Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { NoteMetadata } from "@/lib/api/types";
import { UNKNOWN_BRIDGE_OPENING } from "@/lib/bridges/label";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import { keptBehindMessage } from "@/lib/transport/errors";

type Props = {
  note: NoteMetadata;
  /** The bridge that filed it, by the label it was approved under. */
  pairingLabel: string;
  /** The list of bridges does not hold it: `pairingLabel` is the stand-in. */
  bridgeUnknown?: boolean;
  busy?: boolean;
  onKeep: (noteId: string) => void;
  onRemove: (noteId: string) => void;
};

/**
 * A note a bridge filed without review in a folder that is not trusted. It is
 * already in the vault (made private or shared, as its folder says), so the
 * choice is whether to keep it there or move it to the trash. Laid out like a
 * proposal card so the queue reads as one list. One filed by a bridge kept on an
 * old key says so, and offers only Remove.
 */
export function LandedOutsideCard(props: Props) {
  // A note this page cannot read has no path to judge its folder by.
  const placeUnknown = () => props.note.unreadable && props.note.path === null;
  return (
    <Card elevation="flat" padding="md" class="gap-3" data-testid="landed-outside-card">
      <div class="flex items-center justify-between gap-3">
        <div class="flex items-center gap-2">
          <Show when={props.note.landed_outside_trusted && !placeUnknown()}>
            <Badge data-badge="landed-outside">landed outside a trusted folder</Badge>
          </Show>
          <Show when={props.note.unreadable}>
            <Badge data-badge="unreadable">unreadable</Badge>
          </Show>
        </div>
        <span
          class="font-sans text-caption text-fg-tertiary tabular-nums"
          title={shortDate(props.note.created_at)}
        >
          {relativeTime(props.note.created_at)}
        </span>
      </div>

      <Show
        when={props.note.unreadable}
        fallback={
          <Show
            when={props.note.kept_behind}
            fallback={
              <p class="font-sans text-body text-fg-secondary">
                An agent added this note without review, but its folder is not trusted. It is now
                only as visible to agents as its folder allows.
              </p>
            }
          >
            <p class="m-0 font-sans text-body text-danger" role="alert" data-testid="kept-behind">
              {keptBehindMessage(
                {
                  inline: props.pairingLabel,
                  opening: props.bridgeUnknown ? UNKNOWN_BRIDGE_OPENING : props.pairingLabel,
                },
                "note",
              )}
            </p>
          </Show>
        }
      >
        <p class="font-sans text-body text-fg-secondary">
          <Show
            when={props.note.landed_outside_trusted}
            fallback="This note could not be opened here, so it stays where it is, at the level it has now. If agents could read it, they still can, until you remove it."
          >
            <Show
              when={placeUnknown()}
              fallback="An agent added this note without review, but its folder is not trusted, and it cannot be opened to take it back. If agents could read it, they still can, until you remove it."
            >
              An agent added this note without review, and it cannot be opened here. If agents could
              read it, they still can, until you remove it.
            </Show>
          </Show>
        </p>
      </Show>

      <div class="flex items-center gap-2 flex-wrap font-mono text-caption text-fg-tertiary">
        <Show when={props.note.origin}>
          <span class="i-iconoir-arrow-up-right icon-xs" aria-hidden="true" />
          <span>from</span>
          <span class="text-fg-secondary">{props.pairingLabel}</span>
          <Show when={props.note.origin?.model}>
            {(m) => (
              <>
                <span aria-hidden="true">·</span>
                <span class="text-fg-secondary">{m()}</span>
              </>
            )}
          </Show>
          <span aria-hidden="true">·</span>
        </Show>
        {/* A note with no path has no folder: the note list shows it in Unfiled. */}
        <span>{props.note.path === null && !props.note.unreadable ? "in" : "at"}</span>
        <span class="text-fg-secondary truncate" data-testid="landed-outside-path">
          {props.note.path ?? (props.note.unreadable ? "no readable path" : "Unfiled")}
        </span>
      </div>

      <div class="flex justify-end gap-2 pt-2 border-t border-hairline-3">
        <Button
          variant="secondary"
          size="sm"
          disabled={props.busy}
          onClick={() => props.onRemove(props.note.note_id)}
        >
          Remove
        </Button>
        <Show when={!props.note.unreadable && !props.note.kept_behind}>
          <Button
            variant="primary"
            size="sm"
            disabled={props.busy}
            onClick={() => props.onKeep(props.note.note_id)}
          >
            Keep
          </Button>
        </Show>
      </div>
    </Card>
  );
}
