import { A } from "@solidjs/router";
import { createSignal, Show } from "solid-js";
import { NoticesView } from "@/components/chrome/NoticesView";
import { type ListedNotice, noticeHref, noticeText } from "@/lib/notices/notices";
import { noticesEnabled, useNotices } from "@/lib/notices/store";

/**
 * The top bar's notices: a bell with a badge counting what is new, and a
 * short list under it, newest first: what agents did, each line naming the
 * bridge and a count, and paid time ending. Each leads to where it can be
 * acted on. Gone entirely while notices are turned off in Settings.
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

  const text = (notice: ListedNotice) =>
    noticeText(notice, "bridgeId" in notice ? view.nameOf(notice.bridgeId) : null);

  return (
    <>
      <NoticesView
        notices={view.notices()}
        unread={view.unread()}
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
