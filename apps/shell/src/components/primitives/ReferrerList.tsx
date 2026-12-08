import { For, Show } from "solid-js";

type ReferrerListProps = {
  /** The line above the list, e.g. "2 notes reference this note and ...:". */
  readonly lead: string;
  readonly referrers: ReadonlyArray<{ readonly name: string }>;
  /** Some notes' text could not be read, so links in it are not listed. */
  readonly textUnread?: boolean;
};

/**
 * The notes a delete would leave pointing at nothing: a line saying so, then
 * one row per note, scrolling past a few, and a line when some notes' text
 * could not be read. Renders nothing when there is nothing to say.
 */
export function ReferrerList(props: ReferrerListProps) {
  return (
    <Show when={props.referrers.length > 0 || props.textUnread}>
      <div class="flex flex-col gap-1">
        <Show when={props.referrers.length > 0}>
          <p class="font-sans text-caption text-fg-secondary">{props.lead}</p>
          {/* A truncated row clips its overflow, so a flex column would shrink
              it to nothing rather than scroll: rows keep their height. */}
          <ul class="flex flex-col gap-0.5 list-none pl-0 max-h-40 overflow-y-auto">
            <For each={props.referrers}>
              {(r) => (
                <li class="shrink-0 font-sans text-caption text-fg truncate">
                  <span
                    class="i-iconoir-arrow-up-right icon-xs text-fg-tertiary"
                    aria-hidden="true"
                  />{" "}
                  {r.name}
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={props.textUnread}>
          <p class="font-sans text-caption text-fg-secondary">
            Some notes' text could not be read, so links in it were not checked.
          </p>
        </Show>
      </div>
    </Show>
  );
}
