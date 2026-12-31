import { A } from "@solidjs/router";
import { createSignal, type JSX, onCleanup, Show } from "solid-js";
import { CopyUpdatePrompt } from "@/components/account/CopyUpdatePrompt";
import { NoticesView } from "@/components/chrome/NoticesView";
import { Button } from "@/components/primitives/Button";
import { refreshBridgeDirectory } from "@/lib/bridges/directory";
import { KEY_CHANGE_TEXT, KEY_CHANGE_TITLE, useKeyChange } from "@/lib/bridges/key-change";
import { ANNOUNCEMENT, useAnnouncement } from "@/lib/notices/announcement";
import {
  BRIDGE_UPDATE_TITLE,
  bridgeUpdateText,
  useBridgeUpdate,
} from "@/lib/notices/bridge-update";
import { type ListedNotice, noticeHref, noticeText } from "@/lib/notices/notices";
import { type NoticesView as Held, noticesEnabled, useNotices } from "@/lib/notices/store";

/**
 * The top bar's notices: a bell with a badge counting what is new, and a
 * short list under it, newest first: what agents did, each line naming the
 * bridge and a count, and paid time ending. Each leads to where it can be
 * acted on. While notices are turned off in Settings it is there only for what
 * is pinned above them, which is not one of them: an announcement, that a newer
 * bridge is out, or that disconnecting one is not finished.
 */
export function NoticesButton(props: {
  /** Focuses the control beside the bell, for when the bell itself goes. */
  readonly focusBeside: () => void;
}) {
  const pinned = usePinned();
  return (
    <>
      <Show
        when={noticesEnabled()}
        fallback={
          <Show when={pinned.count() > 0}>
            <Bell view={NONE} off pinned={pinned} focusBeside={props.focusBeside} />
          </Show>
        }
      >
        <Notices pinned={pinned} />
      </Show>

      {/* In place before what is pinned is, so a screen reader hears it come;
          one each, so neither is said again when the other changes. */}
      <span class="sr-only" aria-live="polite">
        {pinned.announcement.current() ? `${ANNOUNCEMENT.title}. See Notifications.` : ""}
      </span>
      <span class="sr-only" aria-live="polite">
        {pinned.update.current() ? `${BRIDGE_UPDATE_TITLE}. See Notifications.` : ""}
      </span>
      <span class="sr-only" aria-live="polite">
        {pinned.keyChange.stuck() ? `${KEY_CHANGE_TITLE}. See Notifications.` : ""}
      </span>
    </>
  );
}

/** What is pinned above the list: each counts as new until dismissed. */
function usePinned() {
  const announcement = useAnnouncement();
  const update = useBridgeUpdate();
  const keyChange = useKeyChange();
  const count = () =>
    [announcement.current(), update.current(), keyChange.stuck()].filter(Boolean).length;
  return { announcement, update, keyChange, count };
}

type Pinned = ReturnType<typeof usePinned>;

/** Notices turned off: none held, and none listened for. Opening the list still
 *  reads the bridges again, for the notice of a newer one. */
const NONE: Held = {
  notices: () => [],
  unread: () => 0,
  nameOf: () => null,
  markRead: () => void refreshBridgeDirectory(),
  clear: () => {},
};

function Notices(props: { pinned: Pinned }) {
  const view = useNotices();
  return <Bell view={view} pinned={props.pinned} />;
}

function Bell(props: {
  view: Held;
  pinned: Pinned;
  /** Notices are turned off: the list says nothing of agents. */
  off?: boolean;
  /** Focuses the control beside the bell, for when the bell goes with the last
   *  thing pinned. */
  focusBeside?: () => void;
}) {
  const view = props.view;
  const { pinned, focusBeside } = props;
  const [open, setOpen] = createSignal(false);

  const text = (notice: ListedNotice) =>
    noticeText(notice, "bridgeId" in notice ? view.nameOf(notice.bridgeId) : null);

  // Something pinned has gone, and what held focus with it: keep focus in the
  // bar, beside the bell when that goes too.
  function keepFocus(focusBell: () => void): void {
    if (props.off && pinned.count() === 0) focusBeside?.();
    else focusBell();
  }
  function dismiss(item: { readonly dismiss: () => void }, focusBell: () => void): void {
    item.dismiss();
    keepFocus(focusBell);
  }

  return (
    <>
      <NoticesView
        notices={view.notices()}
        unread={view.unread() + pinned.count()}
        text={text}
        line={(line) => (
          <A
            href={noticeHref(line.notice)}
            class={`${line.class} focus-ring`}
            onClick={() => line.close(false)}
          >
            {line.children}
          </A>
        )}
        open={open()}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) view.markRead();
        }}
        onClear={view.clear}
        pinnedOnly={props.off}
        pinned={(focusBell) => (
          <>
            <Show when={pinned.keyChange.stuck()}>
              {(why) => (
                <PinnedNotice
                  title={KEY_CHANGE_TITLE}
                  text={`${KEY_CHANGE_TEXT} ${why()}`}
                  action={
                    <Button size="sm" variant="secondary" onClick={pinned.keyChange.finish}>
                      {pinned.keyChange.finishing() ? "Finishing…" : "Finish it"}
                    </Button>
                  }
                  onDismiss={() => dismiss(pinned.keyChange, focusBell)}
                  onGoneWithFocus={() => {
                    if (open()) keepFocus(focusBell);
                  }}
                />
              )}
            </Show>
            <Show when={pinned.announcement.current()}>
              {(a) => (
                <PinnedNotice
                  title={a().title}
                  text={a().text}
                  onDismiss={() => dismiss(pinned.announcement, focusBell)}
                />
              )}
            </Show>
            <Show when={pinned.update.current()}>
              {(names) => (
                <PinnedNotice
                  title={BRIDGE_UPDATE_TITLE}
                  text={
                    <>
                      {bridgeUpdateText(names())}{" "}
                      <A
                        href="/settings#bridges"
                        class="text-fg-secondary underline focus-ring rounded-sm"
                        onClick={() => setOpen(false)}
                      >
                        Settings
                      </A>
                      .
                    </>
                  }
                  action={<CopyUpdatePrompt />}
                  onDismiss={() => dismiss(pinned.update, focusBell)}
                  // By itself, once its bridges updated; not as the list closes.
                  onGoneWithFocus={() => {
                    if (open()) keepFocus(focusBell);
                  }}
                />
              )}
            </Show>
          </>
        )}
        empty={(close) => (
          <>
            Earlier proposals are in{" "}
            <A
              href="/reviewing/history"
              class="text-fg-secondary underline focus-ring rounded-sm"
              onClick={() => close(false)}
            >
              History
            </A>
            .
          </>
        )}
      />

      {/* Says each new notice to a screen reader without moving focus. */}
      <span class="sr-only" aria-live="polite" data-testid="notices-announce">
        {(() => {
          const newest = view.notices()[0];
          return newest?.unread ? text(newest) : "";
        })()}
      </span>
    </>
  );
}

/** Something pinned above the list, until it is dismissed. */
function PinnedNotice(props: {
  readonly title: string;
  readonly text: JSX.Element;
  /** What to do about it, before Dismiss. */
  readonly action?: JSX.Element;
  readonly onDismiss: () => void;
  /** It is going while focus is inside it. */
  readonly onGoneWithFocus?: () => void;
}) {
  let section: HTMLElement | undefined;
  onCleanup(() => {
    if (section?.contains(document.activeElement)) props.onGoneWithFocus?.();
  });
  return (
    <section ref={section} class="notices-panel__pinned" aria-label={props.title}>
      <p class="m-0 font-medium">{props.title}</p>
      <p class="mt-1 mb-2 text-fg-secondary [overflow-wrap:anywhere]">{props.text}</p>
      <div class="flex flex-wrap gap-2">
        {props.action}
        <Button
          size="sm"
          variant="secondary"
          aria-label={`Dismiss: ${props.title}`}
          onClick={props.onDismiss}
        >
          Dismiss
        </Button>
      </div>
    </section>
  );
}
