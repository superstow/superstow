import { type Accessor, createEffect, createMemo, createSignal } from "solid-js";
import type { WsEvent } from "@/lib/api/types";
import type { Lapse } from "@/lib/billing/lapse";
import { useLapse } from "@/lib/billing/use-lapse";
import {
  refreshBridgeDirectory,
  resetBridgeDirectory,
  useBridgeDirectory,
} from "@/lib/bridges/directory";
import { forgetDeclined, listenDeclined } from "@/lib/proposals/declined";
import { type Delivery, realtime } from "@/lib/realtime";
import { accountId } from "@/lib/session/store";
import {
  applyNoticesEnabled,
  getNoticesEnabled,
  isLapseNoticeSeen,
  markLapseNoticeSeen,
} from "@/lib/theme";
import type { DeclinedProposal } from "@/lib/transport";
import { createHold } from "@/lib/ui/shared-query";
import {
  addNotice,
  type DeclinedNotice,
  type LapseNotice,
  type ListedNotice,
  listedNotices,
  lowerProposals,
  MAX_NOTICES,
  type Notice,
  noticeOf,
} from "./notices";

/**
 * The notices, shared by everything that shows them. They are about what
 * happened while this tab was open, and they go when the last reader does (a
 * lock or sign-out leaves the workspace). What agents did is also kept in the
 * tab's session storage, so a reload keeps the bell's count: it names bridges
 * and the proposals it counted by id and counts events, never a note. A declined proposal's notice names
 * notes, so it is held in memory only.
 *
 * Events the connection replays when it starts afresh are history, not news,
 * and make no notice. Bridges are named from the shared bridge directory,
 * which reads the list again when an event names a bridge it does not hold.
 *
 * The notice of paid time ending is not an event but a state, so it is held
 * apart: it comes back until it has been read in this browser, and goes when
 * it stops being true (time was added, or ending became ended).
 */
const [enabled, setEnabled] = createSignal(getNoticesEnabled());
const [notices, setNotices] = createSignal<ReadonlyArray<Notice>>([]);
const [lapse, setLapse] = createSignal<LapseNotice | null>(null);
const [declines, setDeclines] = createSignal<ReadonlyArray<DeclinedNotice>>([]);

let sequence = 0;
/** The bridges' proposals the notices count, by id: a decline lowers only
 *  what was counted, never another proposal's notice. */
const counted = new Set<string>();

/** Where this tab keeps the bridges' notices across a reload. */
const KEPT_KEY = "superstow.notices";

const KINDS: ReadonlySet<string> = new Set(["proposal", "landed", "connected", "disconnected"]);

function isNotice(v: unknown): v is Notice {
  if (typeof v !== "object" || v === null) return false;
  const n = v as Record<string, unknown>;
  return (
    typeof n.kind === "string" &&
    KINDS.has(n.kind) &&
    typeof n.bridgeId === "string" &&
    typeof n.count === "number" &&
    typeof n.at === "number" &&
    typeof n.unread === "boolean"
  );
}

/** The session storage, where there is one this page may use. */
function tabStorage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Keep the bridges' notices, and the proposals they counted, for a reload
 *  of this tab, for this account: a decline after the reload still lowers
 *  what was counted before it. */
function keep(list: ReadonlyArray<Notice>): void {
  const storage = tabStorage();
  const account = accountId();
  try {
    if (!storage) return;
    if (list.length === 0 || account === null) storage.removeItem(KEPT_KEY);
    else {
      storage.setItem(KEPT_KEY, JSON.stringify({ account, notices: list, counted: [...counted] }));
    }
  } catch {
    // Full or refused: the notices are still shown, just not kept.
  }
}

/** The notices this tab kept before a reload, for the account signed in now,
 *  with the proposals they counted put back. */
function kept(): ReadonlyArray<Notice> {
  const account = accountId();
  try {
    const raw = tabStorage()?.getItem(KEPT_KEY);
    if (!raw || account === null) return [];
    const parsed = JSON.parse(raw) as { account?: unknown; notices?: unknown; counted?: unknown };
    if (parsed.account !== account || !Array.isArray(parsed.notices)) return [];
    if (Array.isArray(parsed.counted)) {
      for (const id of parsed.counted) if (typeof id === "string") counted.add(id);
    }
    return parsed.notices
      .filter(isNotice)
      .slice(0, MAX_NOTICES)
      .map((n) => ({ ...n, id: `notice-${++sequence}` }));
  } catch {
    return [];
  }
}

/** Change the bridges' notices, and keep them for a reload. */
function updateNotices(next: (list: ReadonlyArray<Notice>) => ReadonlyArray<Notice>): void {
  keep(setNotices(next));
}

function hear(event: WsEvent, delivery: Delivery): void {
  if (!enabled() || delivery.history) return;
  const news = noticeOf(event);
  if (!news) return;
  if (news.kind === "proposal" && event.type === "proposal.created") {
    counted.add(event.proposal.proposal_id);
  }
  updateNotices((list) =>
    addNotice(list, news.kind, news.bridgeId, Date.now(), () => `notice-${++sequence}`),
  );
}

/** Proposals declined unseen never waited: the bell counts the decline, named
 *  by the notes' paths, in place of the ones it counted. One the open queue
 *  already showed is listed as read, so it is not told twice. */
function heardDeclined(declined: ReadonlyArray<DeclinedProposal>, seen: boolean): void {
  const byBridge = new Map<string, number>();
  for (const d of declined) {
    if (!counted.delete(d.proposalId)) continue;
    byBridge.set(d.bridgeId, (byBridge.get(d.bridgeId) ?? 0) + 1);
  }
  updateNotices((list) => {
    let next = list;
    for (const [bridgeId, by] of byBridge) next = lowerProposals(next, bridgeId, by);
    return next;
  });
  const notice: DeclinedNotice = {
    id: `notice-${++sequence}`,
    kind: "declined",
    paths: declined.map((d) => d.path),
    at: Date.now(),
    unread: !seen,
  };
  setDeclines((list) => [notice, ...list].slice(0, MAX_NOTICES));
}

/** Hold the notice of the lapse as it now stands, unless it was seen before. */
function noteLapse(now: Lapse | null): void {
  setLapse((held) => {
    if (!now || now.kind === "paid-long-ended") return null;
    if (held && held.kind === now.kind && held.endsAt === now.endsAt) return held;
    if (isLapseNoticeSeen(now)) return null;
    const { kind, endsAt } = now;
    return { id: `notice-${++sequence}`, kind, endsAt, at: Date.now(), unread: true };
  });
}

/** The lapse notice has been in front of the person: not shown here again. */
function lapseSeen(): void {
  const held = lapse();
  if (!held) return;
  markLapseNoticeSeen(held);
  if (held.unread) setLapse({ ...held, unread: false });
}

function dropAll(): void {
  counted.clear();
  updateNotices(() => []);
  setLapse(null);
  setDeclines([]);
}

/** Hear events while anything shows the notices; drop them when nothing does. */
const holdHearing = createHold(() => {
  // What this tab heard before a reload, unless something was heard since.
  if (notices().length === 0) setNotices(kept());
  const unsubscribe = realtime.subscribeToEvents(hear);
  const unsubscribeDeclined = listenDeclined(heardDeclined);
  return () => {
    unsubscribe();
    unsubscribeDeclined();
    dropAll();
  };
});

export interface NoticesView {
  readonly notices: Accessor<ReadonlyArray<ListedNotice>>;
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
  const current = useLapse();
  holdHearing();
  createEffect(() => {
    const now = current();
    // Undefined is a plan not known: say nothing new, drop nothing.
    if (now !== undefined) noteLapse(now);
  });
  const listed = createMemo(() => listedNotices(notices(), lapse(), declines()));
  return {
    notices: listed,
    unread: () => listed().reduce((n, notice) => n + (notice.unread ? 1 : 0), 0),
    nameOf: bridges.nameOf,
    markRead: () => {
      if (notices().some((n) => n.unread)) {
        updateNotices((list) => list.map((n) => (n.unread ? { ...n, unread: false } : n)));
      }
      if (declines().some((n) => n.unread)) {
        setDeclines((list) => list.map((n) => (n.unread ? { ...n, unread: false } : n)));
      }
      lapseSeen();
      void refreshBridgeDirectory();
    },
    clear: () => {
      lapseSeen();
      dropAll();
    },
  };
}

/** Whether notices are on in this browser. */
export const noticesEnabled: Accessor<boolean> = enabled;

/** Turn notices on or off in this browser. Off drops the ones held. */
export function setNoticesEnabled(on: boolean): void {
  applyNoticesEnabled(on);
  setEnabled(on);
  if (!on) dropAll();
}

/** Drop the notices held: the session ended, and a decline names a note. */
export function dropNotices(): void {
  dropAll();
}

/** Test seam: forget the shared state between suites. */
export function _resetNoticesForTests(): void {
  sequence = 0;
  dropAll();
  forgetDeclined();
  setEnabled(getNoticesEnabled());
  resetBridgeDirectory();
}
