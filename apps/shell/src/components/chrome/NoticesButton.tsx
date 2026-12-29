import { A } from "@solidjs/router";
import { createSignal, Show } from "solid-js";
import { NoticesView } from "@/components/chrome/NoticesView";
import { Button } from "@/components/primitives/Button";
import { ANNOUNCEMENT, useAnnouncement } from "@/lib/notices/announcement";
import { type ListedNotice, noticeHref, noticeText } from "@/lib/notices/notices";
import { type NoticesView as Held, noticesEnabled, useNotices } from "@/lib/notices/store";

/**
 * The top bar's notices: a bell with a badge counting what is new, and a
 * short list under it, newest first: what agents did, each line naming the
 * bridge and a count, and paid time ending. Each leads to where it can be
 * acted on. While notices are turned off in Settings it is there only for an
 * announcement, which is not one of them.
 */
export function NoticesButton(props: {
  /** Focuses the control beside the bell, for when the bell itself goes. */
  readonly focusBeside: () => void;
}) {
  const announcement = useAnnouncement();
  return (
    <>
      <Show
        when={noticesEnabled()}
        fallback={
          <Show when={announcement.current()}>
            <Bell view={NONE} off announcement={announcement} onDismissed={props.focusBeside} />
          </Show>
        }
      >
        <Notices announcement={announcement} />
      </Show>

      {/* In place before the announcement is, so a screen reader hears it come. */}
      <span class="sr-only" aria-live="polite">
        {announcement.current() ? `${ANNOUNCEMENT.title}. See Notifications.` : ""}
      </span>
    </>
  );
}

/** Notices turned off: none held, and none listened for. */
const NONE: Held = {
  notices: () => [],
  unread: () => 0,
  nameOf: () => null,
  markRead: () => {},
  clear: () => {},
};

type Announcement = ReturnType<typeof useAnnouncement>;

function Notices(props: { announcement: Announcement }) {
  const view = useNotices();
  return <Bell view={view} announcement={props.announcement} />;
}

function Bell(props: {
  view: Held;
  announcement: Announcement;
  /** Notices are turned off: the list says nothing of agents. */
  off?: boolean;
  /** Places focus after a dismissal; back on the bell unless given. */
  onDismissed?: () => void;
}) {
  const view = props.view;
  const { onDismissed } = props;
  const [open, setOpen] = createSignal(false);

  const text = (notice: ListedNotice) =>
    noticeText(notice, "bridgeId" in notice ? view.nameOf(notice.bridgeId) : null);

  return (
    <>
      <NoticesView
        notices={view.notices()}
        unread={view.unread() + (props.announcement.current() ? 1 : 0)}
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
          <Show when={props.announcement.current()}>
            {(a) => (
              <section class="notices-panel__pinned" aria-label={a().title}>
                <p class="m-0 font-medium">{a().title}</p>
                <p class="mt-1 mb-2 text-fg-secondary">{a().text}</p>
                <Button
                  size="sm"
                  variant="secondary"
                  aria-label={`Dismiss: ${a().title}`}
                  onClick={() => {
                    props.announcement.dismiss();
                    // This button goes with it; keep focus in the bar.
                    (onDismissed ?? focusBell)();
                  }}
                >
                  Dismiss
                </Button>
              </section>
            )}
          </Show>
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
