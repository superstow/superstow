import { type Accessor, createSignal, onCleanup, onMount } from "solid-js";
import type { WsEvent } from "@/lib/api/types";
import { type Delivery, realtime } from "@/lib/realtime";
import { applyNoticesEnabled, getNoticesEnabled } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { addNotice, type Notice, noticeOf } from "./notices";

/**
 * The notices, shared by everything that shows them. Held in memory only:
 * they are about what happened while this tab was open, and they go when the
 * last reader does (a lock or sign-out leaves the workspace).
 *
 * Events the connection replays when it starts afresh are history, not news,
 * and make no notice. Bridges are named from the account's list of them,
 * read once and again whenever an event names one this tab does not know.
 */
const [enabled, setEnabled] = createSignal(getNoticesEnabled());
const [notices, setNotices] = createSignal<ReadonlyArray<Notice>>([]);
const [names, setNames] = createSignal<ReadonlyMap<string, string>>(new Map());

let readers = 0;
let unsubscribe: (() => void) | null = null;
let sequence = 0;
let namesInFlight: Promise<void> | null = null;
let namesAgain = false;

/** Read the bridges' names. One asked for while a read runs runs after it:
 *  that read may predate the bridge that prompted this one. */
function refreshNames(): void {
  if (namesInFlight) {
    namesAgain = true;
    return;
  }
  namesInFlight = transport.pairings
    .list()
    .then((list) => {
      setNames(new Map(list.map((p) => [p.pairing_id, p.label])));
    })
    .catch(() => {
      // Not fatal: a notice says "a bridge" until the next read.
    })
    .finally(() => {
      namesInFlight = null;
      if (namesAgain) {
        namesAgain = false;
        refreshNames();
      }
    });
}

function hear(event: WsEvent, delivery: Delivery): void {
  if (!enabled() || delivery.history) return;
  const news = noticeOf(event);
  if (!news) return;
  setNotices((list) =>
    addNotice(list, news.kind, news.bridgeId, Date.now(), () => `notice-${++sequence}`),
  );
  // A new bridge, or one this tab has not heard of: its name is not held yet.
  if (news.kind === "connected" || !names().has(news.bridgeId)) refreshNames();
}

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
  onMount(() => {
    readers += 1;
    if (readers === 1) {
      refreshNames();
      unsubscribe = realtime.subscribeToEvents(hear);
    }
    onCleanup(() => {
      readers -= 1;
      if (readers === 0) {
        unsubscribe?.();
        unsubscribe = null;
        setNotices([]);
        setNames(new Map());
      }
    });
  });
  return {
    notices,
    unread: () => notices().reduce((n, notice) => n + (notice.unread ? 1 : 0), 0),
    nameOf: (bridgeId) => names().get(bridgeId) ?? null,
    markRead: () => {
      if (notices().some((n) => n.unread)) {
        setNotices((list) => list.map((n) => (n.unread ? { ...n, unread: false } : n)));
      }
      refreshNames();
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
  unsubscribe?.();
  unsubscribe = null;
  readers = 0;
  sequence = 0;
  namesInFlight = null;
  namesAgain = false;
  setNotices([]);
  setNames(new Map());
  setEnabled(getNoticesEnabled());
}
