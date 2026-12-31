import { type JSX, Match, Show, Switch } from "solid-js";
import type { SaveState } from "@/lib/notes/note-saver";

type Props = {
  state: SaveState;
  /** The save on the wire has gone a long time unanswered. */
  stalled?: boolean;
  /** When the note was last saved, shown as "Saved 14:02" while all is saved. */
  savedAt?: Date | null;
};

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

/** The status words: cut short with an ellipsis when the bar runs out of room. */
function Label(props: { class?: string; children: JSX.Element }) {
  return <span class={`min-w-0 truncate ${props.class ?? ""}`}>{props.children}</span>;
}

/**
 * The note's save state, a short mono label in the top bar: the time of the
 * last save while nothing is waiting, then Edited / Saving, or what went
 * wrong in the text colour. `aria-live="polite"` so assistive tech hears
 * changes without interrupting other speech. It can shrink below its
 * natural width (`min-w-0`), so a narrow bar cuts the words short rather
 * than being pushed wider.
 */
export function SaveStatus(props: Props) {
  return (
    <span
      aria-live="polite"
      class="inline-flex min-w-0 items-center gap-1.5 font-mono text-[10.5px] tracking-[0.04em] uppercase whitespace-nowrap text-fg-tertiary"
      data-state={props.state}
    >
      <Switch>
        <Match when={props.state === "idle" || props.state === "saved"}>
          <Show when={Number.isNaN(props.savedAt?.getTime()) ? null : props.savedAt}>
            {(at) => <Label>Saved {TIME.format(at())}</Label>}
          </Show>
        </Match>
        <Match when={props.state === "dirty"}>
          <Label>Edited</Label>
        </Match>
        <Match when={props.state === "saving"}>
          <Label>{props.stalled ? "Still saving" : "Saving…"}</Label>
        </Match>
        <Match when={props.state === "conflict"}>
          <span aria-hidden="true" class="i-iconoir-warning-triangle icon-xs text-danger" />
          <Label class="text-fg">Conflict</Label>
        </Match>
        <Match when={props.state === "full"}>
          <span aria-hidden="true" class="i-iconoir-database-warning icon-xs text-warning" />
          <Label class="text-fg">Not saved: out of room</Label>
        </Match>
        <Match when={props.state === "gone"}>
          <span aria-hidden="true" class="i-iconoir-trash icon-xs text-danger" />
          <Label class="text-fg">Not saved: note deleted</Label>
        </Match>
        <Match when={props.state === "error"}>
          <span aria-hidden="true" class="i-iconoir-xmark icon-xs text-danger" />
          <Label class="text-fg">Save failed</Label>
        </Match>
      </Switch>
    </span>
  );
}
