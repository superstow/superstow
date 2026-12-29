import { createEffect, createUniqueId, For, type JSX, Show } from "solid-js";
import { BAR_BUTTON } from "@/components/chrome/TopBarView";
import { relativeTime } from "@/lib/format/datetime";
import { dismissOnEscape, dismissOnPressOutside } from "@/lib/ui/dismiss";

/** Above this, the badge says "9+": it is a nudge, not a tally. */
const BADGE_MAX = 9;

/** What the list needs of a notice; its words come from `text`. */
type Listable = { readonly id: string; readonly at: number };

/** What a line in the list is drawn with, whatever element it is. */
export type NoticeLineProps<N> = {
  readonly notice: N;
  readonly class: string;
  /** Closes the list, putting focus back on the bell if asked. */
  readonly close: (refocus: boolean) => void;
  readonly children: JSX.Element;
};

type Props<N extends Listable> = {
  /** Newest first. */
  readonly notices: ReadonlyArray<N>;
  /** How many have not been seen. */
  readonly unread: number;
  readonly text: (notice: N) => string;
  /** One line of the list: a link in the app, what the demo has for one there. */
  readonly line: (props: NoticeLineProps<N>) => JSX.Element;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onClear: () => void;
  /** Shown above the list, and not cleared with it. Given a way to put focus
   *  back on the bell, for when what held it goes. */
  readonly pinned?: (focusBell: () => void) => JSX.Element;
  /** Nothing is listed but what is pinned, so an empty list says nothing. */
  readonly pinnedOnly?: boolean;
  /** Said after "Nothing new" in an empty list: where to find what was before. */
  readonly empty?: (close: (refocus: boolean) => void) => JSX.Element;
  /** What the lines' ages are counted from; the clock unless given. */
  readonly now?: Date;
};

/**
 * The top bar's bell, with a badge counting what is new, and the short list
 * under it, as the app and the landing page's demo of it both draw them.
 */
export function NoticesView<N extends Listable>(props: Props<N>) {
  const panelId = createUniqueId();
  let root: HTMLDivElement | undefined;
  let button: HTMLButtonElement | undefined;

  const label = () => (props.unread > 0 ? `Notifications, ${props.unread} new` : "Notifications");

  // The bell is always in view in the app; the demo's may have scrolled away,
  // and focusing it must not drag the page back.
  const focusBell = () => button?.focus({ preventScroll: true });

  function close(refocus: boolean): void {
    props.onOpenChange(false);
    if (refocus) focusBell();
  }

  // Closes on a press outside it or on Escape, as a menu does.
  createEffect(() => {
    if (!props.open) return;
    dismissOnPressOutside(
      () => [root],
      () => close(false),
    );
    dismissOnEscape(() => close(true));
  });

  return (
    <div class="topbar-notices" ref={root}>
      <button
        ref={button}
        type="button"
        class={`topbar-notices__bell ${BAR_BUTTON}`}
        onClick={() => props.onOpenChange(!props.open)}
        aria-label={label()}
        aria-expanded={props.open}
        aria-controls={props.open ? panelId : undefined}
        title="Notifications"
        data-testid="notices-button"
      >
        <span aria-hidden="true" class="i-iconoir-bell icon-md" />
        <Show when={props.unread > 0}>
          <span aria-hidden="true" class="topbar-notices__badge">
            {props.unread > BADGE_MAX ? `${BADGE_MAX}+` : props.unread}
          </span>
        </Show>
      </button>

      <Show when={props.open}>
        <div id={panelId} class="notices-panel" data-testid="notices-panel">
          <div class="notices-panel__head">
            <span class="notices-panel__title">Notifications</span>
            <Show when={props.notices.length > 0}>
              <button
                type="button"
                class="notices-panel__clear focus-ring"
                onClick={() => {
                  props.onClear();
                  // This button goes with the list; keep focus in the bar.
                  focusBell();
                }}
              >
                Clear
              </button>
            </Show>
          </div>
          {props.pinned?.(focusBell)}
          <Show
            when={props.notices.length > 0}
            fallback={
              <Show when={!props.pinnedOnly}>
                <p class="notices-panel__empty">
                  Nothing new from your agents.
                  <Show when={props.empty}>{(empty) => <> {empty()(close)}</>}</Show>
                </p>
              </Show>
            }
          >
            <ul class="notices-panel__list" aria-label="Notifications">
              <For each={props.notices}>
                {(notice) => {
                  const at = new Date(notice.at).toISOString();
                  return (
                    <li>
                      {props.line({
                        notice,
                        class: "notices-panel__item",
                        close,
                        children: (
                          <>
                            <span class="notices-panel__text">{props.text(notice)}</span>
                            <time class="notices-panel__time" datetime={at}>
                              {relativeTime(at, props.now)}
                            </time>
                          </>
                        ),
                      })}
                    </li>
                  );
                }}
              </For>
            </ul>
          </Show>
        </div>
      </Show>
    </div>
  );
}
