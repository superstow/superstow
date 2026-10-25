import { Match, Switch } from "solid-js";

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
};

/**
 * Reactive caption-sized indicator for the autosave state machine.
 * Lives in the editor's footer. `aria-live="polite"` so assistive
 * tech hears transitions without interrupting other speech.
 */
export function SaveStatus(props: Props) {
  return (
    <span
      aria-live="polite"
      class="inline-flex items-center gap-2 font-sans text-caption text-fg-tertiary"
      data-state={props.state}
    >
      <Switch>
        <Match when={props.state === "idle"}>
          <span aria-hidden="true" class="i-iconoir-circle w-3.5 h-3.5" />
          <span>Idle</span>
        </Match>
        <Match when={props.state === "dirty"}>
          <span aria-hidden="true" class="i-iconoir-edit-pencil w-3.5 h-3.5" />
          <span>Edited</span>
        </Match>
        <Match when={props.state === "saving"}>
          <span aria-hidden="true" class="i-iconoir-refresh-double w-3.5 h-3.5 animate-spin" />
          <span>Saving…</span>
        </Match>
        <Match when={props.state === "saved"}>
          <span aria-hidden="true" class="i-iconoir-check w-3.5 h-3.5 text-fg-secondary" />
          <span>Saved</span>
        </Match>
        <Match when={props.state === "conflict"}>
          <span aria-hidden="true" class="i-iconoir-warning-triangle w-3.5 h-3.5 text-danger" />
          <span class="text-fg">Conflict</span>
        </Match>
        <Match when={props.state === "full"}>
          <span aria-hidden="true" class="i-iconoir-database-warning w-3.5 h-3.5 text-warning" />
          <span class="text-fg">Not saved: out of room</span>
        </Match>
        <Match when={props.state === "gone"}>
          <span aria-hidden="true" class="i-iconoir-trash w-3.5 h-3.5 text-danger" />
          <span class="text-fg">Not saved: note deleted</span>
        </Match>
        <Match when={props.state === "error"}>
          <span aria-hidden="true" class="i-iconoir-xmark w-3.5 h-3.5 text-danger" />
          <span class="text-fg">Save failed</span>
        </Match>
      </Switch>
    </span>
  );
}
