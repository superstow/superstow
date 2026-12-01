import { type Accessor, createSignal } from "solid-js";
import type { WsEvent } from "@/lib/api/types";
import {
  _resetBridgeDirectoryForTests,
  refreshBridgeDirectory,
  useBridgeDirectory,
} from "@/lib/bridges/directory";
import { type Delivery, realtime } from "@/lib/realtime";
import { applyNoticesEnabled, getNoticesEnabled } from "@/lib/theme";
import { createHold } from "@/lib/ui/shared-query";
import { addNotice, type Notice, noticeOf } from "./notices";

/**
 * The notices, shared by everything that shows them. Held in memory only:
 * they are about what happened while this tab was open, and they go when the
 * last reader does (a lock or sign-out leaves the workspace).
 *
 * Events the connection replays when it starts afresh are history, not news,
 * and make no notice. Bridges are named from the shared bridge directory,
 * which reads the list again when an event names a bridge it does not hold.
 */
const [enabled, setEnabled] = createSignal(getNoticesEnabled());
const [notices, setNotices] = createSignal<ReadonlyArray<Notice>>([]);

let sequence = 0;

function hear(event: WsEvent, delivery: Delivery): void {
  if (!enabled() || delivery.history) return;
  const news = noticeOf(event);
  if (!news) return;
  setNotices((list) =>
    addNotice(list, news.kind, news.bridgeId, Date.now(), () => `notice-${++sequence}`),
  );
}

/** Hear events while anything shows the notices; drop them when nothing does. */
const holdHearing = createHold(() => {
  const unsubscribe = realtime.subscribeToEvents(hear);
  return () => {
    unsubscribe();
    setNotices([]);
  };
});

export interface NoticesView {
  readonly notices: Accessor<ReadonlyArray<Notice>>;
  /** How many notices have not been seen. */
  readonly unread: Accessor<number>;
  /** A bridge's name, or null while it is not known. */
  readonly nameOf: (bridgeId: string) => string | null;
  /** The list was opened: everything in it is seen, and names are re-read in
   *  case a bridge was renamed. */
  readonly markRead: () => void;
  readonly clear: () => void;
}

/** The notices, kept fresh while the calling component is mounted. */
export function useNotices(): NoticesView {
  const bridges = useBridgeDirectory();
  holdHearing();
  return {
    notices,
    unread: () => notices().reduce((n, notice) => n + (notice.unread ? 1 : 0), 0),
    nameOf: bridges.nameOf,
    markRead: () => {
      if (notices().some((n) => n.unread)) {
        setNotices((list) => list.map((n) => (n.unread ? { ...n, unread: false } : n)));
      }
      void refreshBridgeDirectory();
    },
    clear: () => setNotices([]),
  };
}

/** Whether notices are on in this browser. */
export const noticesEnabled: Accessor<boolean> = enabled;

/** Turn notices on or off in this browser. Off drops the ones held. */
export function setNoticesEnabled(on: boolean): void {
  applyNoticesEnabled(on);
  setEnabled(on);
  if (!on) setNotices([]);
}

/** Test seam: forget the shared state between suites. */
export function _resetNoticesForTests(): void {
  sequence = 0;
  setNotices([]);
  setEnabled(getNoticesEnabled());
  _resetBridgeDirectoryForTests();
}
