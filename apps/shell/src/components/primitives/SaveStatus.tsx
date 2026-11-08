import { Match, Show, Switch } from "solid-js";

export type SaveState =
  | "idle"
  | "dirty"
  | "saving"
  | "saved"
  | "conflict"
  | "full"
  | "gone"
  | "error";

type Props = {
  state: SaveState;
  /** The save on the wire has gone a long time unanswered. */
  stalled?: boolean;
  /** When the note was last saved, shown as "Saved 14:02" while all is saved. */
  savedAt?: Date | null;
};

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

/**
 * The note's save state, a short mono label in the top bar: the time of the
 * last save while nothing is waiting, then Edited / Saving, or what went
 * wrong in the text colour. `aria-live="polite"` so assistive tech hears
 * changes without interrupting other speech.
 */
export function SaveStatus(props: Props) {
  return (
    <span
      aria-live="polite"
      class="inline-flex items-center gap-1.5 font-mono text-[10.5px] tracking-[0.04em] uppercase whitespace-nowrap text-fg-tertiary"
      data-state={props.state}
    >
      <Switch>
        <Match when={props.state === "idle" || props.state === "saved"}>
          <Show when={props.savedAt}>{(at) => <span>Saved {TIME.format(at())}</span>}</Show>
        </Match>
        <Match when={props.state === "dirty"}>
          <span>Edited</span>
        </Match>
        <Match when={props.state === "saving"}>
          <span>{props.stalled ? "Still saving" : "Saving…"}</span>
        </Match>
        <Match when={props.state === "conflict"}>
          <span aria-hidden="true" class="i-iconoir-warning-triangle icon-xs text-danger" />
          <span class="text-fg">Conflict</span>
        </Match>
        <Match when={props.state === "full"}>
          <span aria-hidden="true" class="i-iconoir-database-warning icon-xs text-warning" />
          <span class="text-fg">Not saved: out of room</span>
        </Match>
        <Match when={props.state === "gone"}>
          <span aria-hidden="true" class="i-iconoir-trash icon-xs text-danger" />
          <span class="text-fg">Not saved: note deleted</span>
        </Match>
        <Match when={props.state === "error"}>
          <span aria-hidden="true" class="i-iconoir-xmark icon-xs text-danger" />
          <span class="text-fg">Save failed</span>
        </Match>
      </Switch>
    </span>
  );
}
