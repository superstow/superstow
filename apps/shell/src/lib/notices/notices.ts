/**
 * Notices: short lines telling the person what their agents did while they
 * were elsewhere in the app, and that their paid time is ending or has ended.
 * Built from the realtime event stream and the plan summary alone, so they can
 * say which bridge did something and how many times, and never anything from a
 * note: the events carry ids, and the server cannot read notes anyway.
 *
 * Pure: the store (`store.ts`) feeds it events and holds the list.
 */

import type { WsEvent } from "@/lib/api/types";
import { type Lapse, lapseText } from "@/lib/billing/lapse";
import { bridgeNoticeText } from "./bridge-notice-text";
import burstMs from "./burst-ms.json";

/** What a notice says happened. */
export type NoticeKind =
  /** A bridge sent proposals that wait in the review queue. */
  | "proposal"
  /** A bridge's changes were saved to trusted notes without review. */
  | "landed"
  /** A bridge was approved, from another tab or device. */
  | "connected"
  /** A bridge was disconnected, from another tab or device. */
  | "disconnected";

export interface Notice {
  readonly id: string;
  readonly kind: NoticeKind;
  /** The bridge it names, by id; its name is looked up when shown. */
  readonly bridgeId: string;
  /** How many events this notice stands for. */
  readonly count: number;
  /** When it last grew, epoch ms. */
  readonly at: number;
  readonly unread: boolean;
}

/** A notice that paid time is ending or has ended. At most one is held. */
export interface LapseNotice extends Lapse {
  readonly id: string;
  readonly kind: "paid-ending" | "paid-ended";
  /** When it was first shown here, epoch ms. */
  readonly at: number;
  readonly unread: boolean;
}

/** Anything the list shows. */
export type ListedNotice = Notice | LapseNotice;

/** Events of one kind from one bridge this close together are one burst.
 *  The server's push notifications group by the same span, read from the
 *  same file. */
export const BURST_MS: number = burstMs;

/** The most notices kept: a short list, not a log. */
export const MAX_NOTICES = 20;

/** What an event is news of: its kind and the bridge it names. */
export interface NoticeEvent {
  readonly kind: NoticeKind;
  readonly bridgeId: string;
}

/** The notice an event makes, or null for one that makes none. Only events a
 *  bridge is named on count: a person's own accept or undo is not news. */
export function noticeOf(event: WsEvent): NoticeEvent | null {
  switch (event.type) {
    case "proposal.created":
      return event.bridge_id ? { kind: "proposal", bridgeId: event.bridge_id } : null;
    case "proposal.resolved":
      return event.bridge_id && event.proposal?.status === "accepted"
        ? { kind: "landed", bridgeId: event.bridge_id }
        : null;
    case "bridge.connected":
      return { kind: "connected", bridgeId: event.bridge_id };
    case "bridge.disconnected":
      return { kind: "disconnected", bridgeId: event.bridge_id };
    default:
      return null;
  }
}

/**
 * The list with one more event in it, newest first. An event of the same kind
 * from the same bridge within a burst of the last one grows that notice,
 * which comes back to the top; anything else starts a new one. A notice
 * already read does not grow, so a count is only ever of what is new.
 */
export function addNotice(
  list: ReadonlyArray<Notice>,
  kind: NoticeKind,
  bridgeId: string,
  now: number,
  makeId: () => string,
): ReadonlyArray<Notice> {
  const index = list.findIndex(
    (n) => n.unread && n.kind === kind && n.bridgeId === bridgeId && now - n.at <= BURST_MS,
  );
  const grown: Notice =
    index === -1
      ? { id: makeId(), kind, bridgeId, count: 1, at: now, unread: true }
      : {
          ...(list[index] as Notice),
          count: (list[index] as Notice).count + 1,
          at: now,
          unread: true,
        };
  const rest = index === -1 ? list : list.filter((_, i) => i !== index);
  return [grown, ...rest].slice(0, MAX_NOTICES);
}

/**
 * The list with `by` fewer of a bridge's proposals: ones it sent that this
 * browser then declined unseen, so they never waited. Taken from its unread
 * notices, newest first; one left with none goes.
 */
export function lowerProposals(
  list: ReadonlyArray<Notice>,
  bridgeId: string,
  by: number,
): ReadonlyArray<Notice> {
  let left = by;
  const out: Notice[] = [];
  for (const n of list) {
    if (left === 0 || !n.unread || n.kind !== "proposal" || n.bridgeId !== bridgeId) {
      out.push(n);
      continue;
    }
    const taken = Math.min(left, n.count);
    left -= taken;
    if (n.count > taken) out.push({ ...n, count: n.count - taken });
  }
  return out;
}

/** Both lists as one, newest first. */
export function listedNotices(
  notices: ReadonlyArray<Notice>,
  lapse: LapseNotice | null,
): ReadonlyArray<ListedNotice> {
  return lapse ? [...notices, lapse].sort((a, b) => b.at - a.at) : notices;
}

/** The notice as a line of text, with the name of the bridge it names, or null
 *  if it names none or the name is not known. */
export function noticeText(notice: ListedNotice, bridge: string | null): string {
  return "bridgeId" in notice ? bridgeNoticeText(notice, bridge) : lapseText(notice);
}

/** Where a notice leads: the queue, its history, or Settings at the bridges or
 *  the plan. */
export function noticeHref(notice: ListedNotice): string {
  switch (notice.kind) {
    case "proposal":
      return "/reviewing";
    case "landed":
      return "/reviewing/history";
    case "connected":
    case "disconnected":
      return "/settings#agents";
    case "paid-ending":
    case "paid-ended":
      return "/settings#plan";
  }
}
