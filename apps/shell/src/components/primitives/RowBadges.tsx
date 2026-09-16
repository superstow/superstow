import { For } from "solid-js";

/**
 * A marker shown after a row's name.
 *
 * `title` is the whole explanation the user gets, so it has to say what the
 * state *is* rather than name the feature: "Shared with agents" and not
 * "sharing".
 */
export type RowBadge = {
  readonly icon: string;
  readonly title: string;
};

/**
 * The markers on one explorer row, folder or note.
 *
 * An array rather than a single badge because sharing and trust are separate,
 * independent decisions and a row can be both: a shared *and* trusted note
 * shows two. Folders and notes render them through this one component so the
 * two row types cannot drift into meaning different things by the same glyph.
 */
export function RowBadges(props: { badges?: ReadonlyArray<RowBadge> }) {
  return (
    <For each={props.badges ?? []}>
      {(badge) => (
        <span
          class={`${badge.icon} icon-xs text-fg-tertiary shrink-0`}
          role="img"
          aria-label={badge.title}
          title={badge.title}
        />
      )}
    </For>
  );
}
