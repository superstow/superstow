import { A } from "@solidjs/router";
import { createSignal, createUniqueId, For, onCleanup, onMount, Show } from "solid-js";
import { iconButton } from "@/components/primitives/icon-button";
import { relativeTime } from "@/lib/format/datetime";
import { type Notice, noticeHref, noticeText } from "@/lib/notices/notices";
import { noticesEnabled, useNotices } from "@/lib/notices/store";

/** A quiet square icon button in the bar. */
const BAR_BUTTON = iconButton({ size: "sm", tone: "quiet" });

/** Above this, the badge says "9+": it is a nudge, not a tally. */
const BADGE_MAX = 9;

/**
 * The top bar's notices: a bell with a badge counting what is new, and a
 * short list under it of what agents did, newest first. Each line names the
 * bridge and a count and leads to where it can be acted on. Gone entirely
 * while notices are turned off in Settings.
 */
export function NoticesButton() {
  return (
    <Show when={noticesEnabled()}>
      <Notices />
    </Show>
  );
}

function Notices() {
  const view = useNotices();
  const [open, setOpen] = createSignal(false);
  const panelId = createUniqueId();
  let root: HTMLDivElement | undefined;
  let button: HTMLButtonElement | undefined;

  const text = (notice: Notice) => noticeText(notice, view.nameOf(notice.bridgeId));
  const label = () => (view.unread() > 0 ? `Notices, ${view.unread()} new` : "Notices");

  function close(refocus: boolean): void {
    setOpen(false);
    if (refocus) button?.focus();
  }

  function toggle(): void {
    if (open()) {
      close(false);
      return;
    }
    setOpen(true);
    view.markRead();
  }

  // Closes on a press outside it or on Escape, as a menu does.
  const onPointerDown = (event: PointerEvent) => {
    if (open() && root && !root.contains(event.target as Node)) close(false);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (open() && event.key === "Escape") close(true);
  };
  onMount(() => {
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    });
  });

  return (
    <div class="topbar-notices" ref={root}>
      <button
        ref={button}
        type="button"
        class={BAR_BUTTON}
        onClick={toggle}
        aria-label={label()}
        aria-expanded={open()}
        aria-controls={open() ? panelId : undefined}
        title="Notices"
        data-testid="notices-button"
      >
        <span aria-hidden="true" class="i-iconoir-bell icon-md" />
        <Show when={view.unread() > 0}>
          <span aria-hidden="true" class="topbar-notices__badge">
            {view.unread() > BADGE_MAX ? `${BADGE_MAX}+` : view.unread()}
          </span>
        </Show>
      </button>

      <Show when={open()}>
        <div id={panelId} class="notices-panel" data-testid="notices-panel">
          <div class="notices-panel__head">
            <span class="notices-panel__title">Notices</span>
            <Show when={view.notices().length > 0}>
              <button
                type="button"
                class="notices-panel__clear focus-ring"
                onClick={() => {
                  view.clear();
                  // This button goes with the list; keep focus in the bar.
                  button?.focus();
                }}
              >
                Clear
              </button>
            </Show>
          </div>
          <Show
            when={view.notices().length > 0}
            fallback={<p class="notices-panel__empty">Nothing new from your agents.</p>}
          >
            <ul class="notices-panel__list" aria-label="Notices">
              <For each={view.notices()}>
                {(notice) => (
                  <li>
                    <A
                      href={noticeHref(notice)}
                      class="notices-panel__item focus-ring"
                      onClick={() => close(false)}
                    >
                      <span class="notices-panel__text">{text(notice)}</span>
                      <time
                        class="notices-panel__time"
                        datetime={new Date(notice.at).toISOString()}
                      >
                        {relativeTime(new Date(notice.at).toISOString())}
                      </time>
                    </A>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </Show>

      {/* Says each new notice to a screen reader without moving focus. */}
      <span class="sr-only" aria-live="polite" data-testid="notices-announce">
        {(() => {
          const newest = view.notices()[0];
          return newest?.unread ? text(newest) : "";
        })()}
      </span>
    </div>
  );
}
