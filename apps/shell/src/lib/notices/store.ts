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
 * happened while the app was open. What agents did is kept in this browser's
 * local storage and shared by its tabs, so every tab's bell counts the same, a
 * reload keeps the count, and a notice read or cleared in one tab is read or
 * cleared in all.
 *
 * They last as long as the session that heard them, in every tab:
 *
 * | What happens                                  | The kept notices            |
 * |-----------------------------------------------|-----------------------------|
 * | a lock, sign-out, Forget or new passphrase    | go, in every tab            |
 * | an idle lock while another tab shows them     | go from the idle tab only   |
 * | an idle lock in the last tab showing them     | go                          |
 * | this tab reloads                              | stay                        |
 * | a page opens while no other tab shows them    | go: the session that heard  |
 * | (the browser was closed, or the session ran   | them ended without a lock   |
 * | out with no lock)                             |                             |
 * What is kept names bridges and the proposals it counted by id and counts
 * events, never a note. A declined proposal's notice names notes, so it is
 * held in this tab's memory only.
 *
 * Every tab hears the same events, so each is counted once by the server's id
 * for it: a tab that hears one another tab already counted takes the list as
 * that tab left it. Events the connection replays when it starts afresh are
 * history, not news, and make no notice. Bridges are named from the shared
 * bridge directory, which reads the list again when an event names a bridge it
 * does not hold.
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
let counted = new Set<string>();
/** The ids of the events counted, newest last, so a tab counts none twice. */
let heardIds: ReadonlyArray<number> = [];

/** Where this browser's tabs keep the bridges' notices. */
const KEPT_KEY = "superstow.notices";
/** The most event ids kept: enough to cover the tabs hearing the same events
 *  moments apart. */
const MAX_HEARD = 200;

const KINDS: ReadonlySet<string> = new Set(["proposal", "landed", "connected", "disconnected"]);

function isNotice(v: unknown): v is Notice {
  if (typeof v !== "object" || v === null) return false;
  const n = v as Record<string, unknown>;
  return (
    typeof n.id === "string" &&
    typeof n.kind === "string" &&
    KINDS.has(n.kind) &&
    typeof n.bridgeId === "string" &&
    typeof n.count === "number" &&
    typeof n.at === "number" &&
    typeof n.unread === "boolean"
  );
}

/** The local storage, where there is one this page may use. */
function browserStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** What the tabs keep: the notices, the proposals they counted, and the
 *  events they heard, for one account. */
interface Kept {
  readonly notices: ReadonlyArray<Notice>;
  readonly counted: ReadonlyArray<string>;
  readonly heard: ReadonlyArray<number>;
}

/** What is kept for the account signed in now, from `raw`; null for nothing,
 *  or for another account's. */
function keptFrom(raw: string | null | undefined): Kept | null {
  const account = accountId();
  try {
    if (!raw || account === null) return null;
    const parsed = JSON.parse(raw) as {
      account?: unknown;
      notices?: unknown;
      counted?: unknown;
      heard?: unknown;
    };
    if (parsed.account !== account || !Array.isArray(parsed.notices)) return null;
    const strings = (v: unknown) =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    return {
      notices: parsed.notices.filter(isNotice).slice(0, MAX_NOTICES),
      counted: strings(parsed.counted),
      heard: Array.isArray(parsed.heard)
        ? parsed.heard.filter((x): x is number => Number.isSafeInteger(x)).slice(-MAX_HEARD)
        : [],
    };
  } catch {
    return null;
  }
}

/** What the tabs keep now. */
function readKept(): Kept | null {
  try {
    return keptFrom(browserStorage()?.getItem(KEPT_KEY));
  } catch {
    return null;
  }
}

/** Take what the tabs keep as this tab's own. */
function adopt(kept: Kept | null): void {
  counted = new Set(kept?.counted ?? []);
  heardIds = kept?.heard ?? [];
  setNotices(kept?.notices ?? []);
}

/** Keep the bridges' notices, the proposals they counted and the events
 *  heard, for every tab of this browser on this account. */
function keep(list: ReadonlyArray<Notice>): void {
  const storage = browserStorage();
  const account = accountId();
  try {
    if (!storage) return;
    if (list.length === 0 || account === null) storage.removeItem(KEPT_KEY);
    else {
      storage.setItem(
        KEPT_KEY,
        JSON.stringify({ account, notices: list, counted: [...counted], heard: heardIds }),
      );
    }
  } catch {
    // Full or refused: the notices are still shown here, just not shared.
  }
}

/** Change the bridges' notices, starting from what the tabs keep now, so a
 *  change another tab made a moment ago is not lost; and keep the result. */
function updateNotices(next: (list: ReadonlyArray<Notice>) => ReadonlyArray<Notice>): void {
  const kept = readKept();
  if (kept) adopt(kept);
  const list = next(notices());
  setNotices(list);
  keep(list);
}

/** A notice's id, unique across the tabs that share it. */
const noticeId = () => `notice-${crypto.randomUUID()}`;

function hear(event: WsEvent, delivery: Delivery): void {
  if (!enabled() || delivery.history) return;
  const news = noticeOf(event);
  if (!news) return;
  updateNotices((list) => {
    // Another tab counted this one already: the list as it left it.
    const id = delivery.eventId;
    if (id !== undefined && heardIds.includes(id)) return list;
    if (id !== undefined) heardIds = [...heardIds, id].slice(-MAX_HEARD);
    if (news.kind === "proposal" && event.type === "proposal.created") {
      counted.add(event.proposal.proposal_id);
    }
    return addNotice(list, news.kind, news.bridgeId, Date.now(), noticeId);
  });
}

/** Another tab changed what is kept (or cleared the storage): this one shows
 *  the same. */
function onStorage(e: StorageEvent): void {
  if (e.key === null) adopt(null);
  else if (e.key === KEPT_KEY) adopt(keptFrom(e.newValue));
}

/** Proposals declined unseen never waited: the bell counts the decline, named
 *  by the notes' paths, in place of the ones it counted. One the open queue
 *  already showed is listed as read, so it is not told twice. */
function heardDeclined(declined: ReadonlyArray<DeclinedProposal>, seen: boolean): void {
  updateNotices((list) => {
    const byBridge = new Map<string, number>();
    for (const d of declined) {
      if (!counted.delete(d.proposalId)) continue;
      byBridge.set(d.bridgeId, (byBridge.get(d.bridgeId) ?? 0) + 1);
    }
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

/** The Web Lock every tab holds, shared, while it shows the notices: how a
 *  tab knows whether another tab of the session is still open. */
const OPEN_LOCK = "superstow-notices-open";
/** In this tab's session storage while it shows the notices: a reload, which
 *  ends the page without its cleanup, finds it and keeps what the tabs kept. */
const HERE_KEY = "superstow.notices.here";

/** This tab's session storage, where there is one this page may use. */
function tabStorage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

/** Lets go of this tab's hold on OPEN_LOCK; resolves once it is gone. */
let letGo: (() => Promise<void>) | null = null;

/** Hold OPEN_LOCK while this tab shows the notices. */
function holdOpen(): void {
  if (letGo || typeof navigator === "undefined" || !navigator.locks) return;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const done = navigator.locks
    .request(OPEN_LOCK, { mode: "shared" }, () => held)
    .then(
      () => undefined,
      () => undefined,
    );
  letGo = () => {
    release();
    return done;
  };
}

/** Whether a tab other than this one shows the notices. Unknown (no Web
 *  Locks) counts as yes: what is kept is then left alone. */
async function otherTabOpen(): Promise<boolean> {
  try {
    if (typeof navigator === "undefined" || !navigator.locks) return true;
    const { held = [] } = await navigator.locks.query();
    return held.some((lock) => lock.name === OPEN_LOCK);
  } catch {
    return true;
  }
}

/** Forget every notice this tab holds, and stop counting as a tab that shows
 *  them. What the tabs keep stays theirs. */
function forgetHere(): Promise<void> {
  adopt(null);
  setLapse(null);
  setDeclines([]);
  try {
    tabStorage()?.removeItem(HERE_KEY);
  } catch {
    // Refused: a reload of this tab may keep what the others keep.
  }
  const going = letGo;
  letGo = null;
  return going?.() ?? Promise.resolve();
}

/** Drop every notice, here and in every tab of this browser. */
function dropAll(): void {
  void forgetHere();
  keep([]);
}

/** Forget the notices here, and drop what the tabs keep unless another tab
 *  still shows them. */
function dropUnlessOtherTab(): void {
  void forgetHere()
    .then(otherTabOpen)
    .then((other) => {
      if (!other) keep([]);
    });
}

/** Hear events while anything shows the notices, and follow the other tabs;
 *  forget them here when nothing does. What the tabs kept is taken on a
 *  reload of this tab, or while another tab is open; otherwise the session
 *  that heard it has ended (the browser closed, or the session ran out with
 *  no lock), and it is dropped. */
const holdHearing = createHold(() => {
  let reloaded = false;
  try {
    const storage = tabStorage();
    reloaded = storage?.getItem(HERE_KEY) === "1";
    storage?.setItem(HERE_KEY, "1");
  } catch {
    // Refused: decided by the other tabs alone.
  }
  let live = true;
  if (reloaded) {
    adopt(readKept());
    holdOpen();
  } else {
    // Asked before this tab holds the lock itself, so it does not count.
    void otherTabOpen().then((other) => {
      if (!live) return;
      if (other) adopt(readKept());
      else if (notices().length === 0) keep([]);
      holdOpen();
    });
  }
  const unsubscribe = realtime.subscribeToEvents(hear);
  const unsubscribeDeclined = listenDeclined(heardDeclined);
  if (typeof window !== "undefined") window.addEventListener("storage", onStorage);
  return () => {
    live = false;
    unsubscribe();
    unsubscribeDeclined();
    if (typeof window !== "undefined") window.removeEventListener("storage", onStorage);
    void forgetHere();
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

/** An idle lock here: the notices go from this tab, and from the others only
 *  if none of them still shows them (they stay unlocked while in use). */
export function dropNoticesHere(): void {
  dropUnlessOtherTab();
}

/** Test seam: forget the shared state between suites. */
export function _resetNoticesForTests(): void {
  sequence = 0;
  dropAll();
  forgetDeclined();
  setEnabled(getNoticesEnabled());
  resetBridgeDirectory();
}
