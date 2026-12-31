/**
 * In-app notices in the top bar: a badge and a short list, fed by the event
 * stream, naming the bridge and a count, and by the plan summary for paid time
 * ending. Events are driven through the in-memory bus the test build's realtime
 * subscribes to; the summary is each test's own.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  onTestFinished,
  vi,
} from "vitest";
import { personRefusal } from "@/lib/api/errors";
import type { BillingSummary, WsEvent } from "@/lib/api/types";
import { refreshBillingSummary } from "@/lib/billing/use-billing-summary";
import { BRIDGE_VERSION } from "@/lib/bridges/setup";
import { shortDate } from "@/lib/format/datetime";
import { ANNOUNCEMENT } from "@/lib/notices/announcement";
import { _resetNoticesForTests, setNoticesEnabled } from "@/lib/notices/store";
import { _resetPendingCountForTests } from "@/lib/proposals/pending-count";
import { publish } from "@/lib/realtime/bus";
import { endSession, sessionStore } from "@/lib/session";
import { applyDismissedAnnouncement } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { type FakePairing, seed, store } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi } from "../../../support/workspace-ui";

const neverPaid: BillingSummary = {
  enabled: true,
  limits: true,
  plan: "free",
  paid_through_at: null,
  storage_used: 0,
  storage_limit: null,
  bridges_used: 0,
  bridge_limit: null,
  payments: [],
};
let summary = neverPaid;

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return {
    ...actual,
    transport: { ...actual.transport, billing: { summary: async () => summary } },
  };
});

const { TopBar } = await import("@/components/chrome/TopBar");
const { WorkspaceUiProvider } = await import("@/components/chrome/workspace-ui");
const { ReviewingPanel } = await import("@/components/reviewing/ReviewingPanel");

beforeEach(async () => {
  // Following a notice link scrolls to its hash, which jsdom cannot do.
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  localStorage.clear();
  sessionStore.signOut();
  seed();
  summary = neverPaid;
  _resetPendingCountForTests();
  _resetNoticesForTests();
  await unlockForTest();
  // Out of the way of the counts below; its own tests bring it back.
  applyDismissedAnnouncement(ANNOUNCEMENT.id);
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStore.signOut();
  lockForTest();
  localStorage.clear();
});

function renderBar() {
  return renderRouted(
    () => (
      <WorkspaceUiProvider value={createWorkspaceUi()}>
        <TopBar statusRef={() => {}} />
      </WorkspaceUiProvider>
    ),
    "/welcome",
  );
}

/** A bridge proposes something; the seed names `pair-001` "Claude Code (dev)". */
const proposed = (id: string, bridge = "pair-001"): WsEvent =>
  ({
    type: "proposal.created",
    bridge_id: bridge,
    proposal: { proposal_id: id, status: "pending" },
  }) as unknown as WsEvent;

const button = () => screen.getByRole("button", { name: /^Notifications/ });

/** Reload the page: it unloads without its cleanup, so what it kept, in this
 *  tab and for all of them, is still there for the bar that renders next. */
function reload(): void {
  const left = { ...sessionStorage };
  cleanup();
  for (const [key, value] of Object.entries(left)) sessionStorage.setItem(key, value);
}

/** Another tab of this browser shows the bell, until the returned release. */
function anotherTabOpen(): () => void {
  let release = () => {};
  void navigator.locks.request(
    "superstow-notices-open",
    { mode: "shared" },
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  onTestFinished(() => release());
  return () => release();
}

/** Where the tabs of this browser keep the bridges' notices. */
const KEPT_KEY = "superstow.notices";

/** Another tab of this browser kept `notices` for acct-one, having heard the
 *  events `heard`, or cleared them (null). This tab hears of it as a browser
 *  tells it, by a storage event. */
function anotherTabKept(
  notices: ReadonlyArray<{ kind: string; count: number; unread: boolean }> | null,
  heard: ReadonlyArray<number> = [],
): void {
  const value =
    notices === null
      ? null
      : JSON.stringify({
          account: "acct-one",
          notices: notices.map((n, i) => ({
            id: `other-${i}`,
            bridgeId: "pair-001",
            at: Date.now(),
            ...n,
          })),
          counted: [],
          heard,
        });
  if (value === null) localStorage.removeItem(KEPT_KEY);
  else localStorage.setItem(KEPT_KEY, value);
  window.dispatchEvent(new StorageEvent("storage", { key: KEPT_KEY, newValue: value }));
}

describe("Notices", () => {
  it("shows nothing new until a bridge does something", () => {
    renderBar();
    expect(button()).toHaveAccessibleName("Notifications");
  });

  it("folds a burst of proposals into one notice naming the bridge and a count", async () => {
    renderBar();
    publish(proposed("prop_1"));
    publish(proposed("prop_2"));
    publish(proposed("prop_3"));
    await waitFor(() => expect(button()).toHaveAccessibleName("Notifications, 1 new"));

    fireEvent.click(button());
    const list = await screen.findByRole("list", { name: "Notifications" });
    await waitFor(() =>
      expect(within(list).getByText("3 proposals from Claude Code (dev)")).toBeInTheDocument(),
    );
    // Opening the list is reading it.
    expect(button()).toHaveAccessibleName("Notifications");
  });

  it("opens the review queue from a proposal notice", async () => {
    const { history } = renderBar();
    publish(proposed("prop_1"));
    fireEvent.click(button());
    const link = await screen.findByRole("link", { name: /1 proposal from/ });
    fireEvent.click(link);
    await waitFor(() => expect(history.get()).toBe("/reviewing"));
  });

  it("says nothing of history the connection replays", async () => {
    renderBar();
    publish(proposed("prop_old"), undefined, { history: true });
    publish({ type: "proposal.created", proposal: { proposal_id: "p" } } as unknown as WsEvent);
    fireEvent.click(button());
    expect(await screen.findByText(/^Nothing new from your agents\./)).toBeInTheDocument();
    expect(button()).toHaveAccessibleName("Notifications");
  });

  it("names a bridge it learns of after loading the names", async () => {
    renderBar();
    // The names are loaded once at mount; this bridge is approved after it.
    await waitFor(() => expect(button()).toBeInTheDocument());
    await Promise.resolve();
    store.pairings.set("pair-002", {
      ...(store.pairings.get("pair-001") as FakePairing),
      pairing_id: "pair-002",
      label: "dev-vps",
    });
    publish(proposed("prop_1", "pair-002"));
    await waitFor(() => expect(button()).toHaveAccessibleName("Notifications, 1 new"));
    // The list is opened only once the name has arrived: opening it re-reads
    // the names itself, which this test is not about.
    await waitFor(() =>
      expect(screen.getByTestId("notices-announce")).toHaveTextContent("1 proposal from dev-vps"),
    );
  });

  // Declined on whatever page read the list: the bell says so, counting the
  // decline in place of the proposal, which never waited. On the queue, which
  // says so itself, the bell lists it as read rather than telling it twice.
  // Declined by another tab or device, this one hears only that it was
  // declined, and says the same. A reload in between still counts the
  // decline in place of the proposal heard before it.
  it.each([
    {
      where: "off the queue",
      by: "this tab",
      queue: false,
      reloaded: false,
      bell: "Notifications, 1 new",
    },
    { where: "on the queue", by: "this tab", queue: true, reloaded: false, bell: "Notifications" },
    {
      where: "by another tab",
      by: "another tab",
      queue: false,
      reloaded: false,
      bell: "Notifications, 1 new",
    },
    {
      where: "after a reload",
      by: "another tab",
      queue: false,
      reloaded: true,
      bell: "Notifications, 1 new",
    },
  ])("names a proposal declined into a private folder in place of the proposal, $where", async ({
    by,
    queue,
    reloaded,
    bell,
  }) => {
    sessionStore.signIn(null, "acct-one");
    let { history } = renderBar();
    await transport.folders.settings.set("travel", "private");
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    const later = new Date(Date.now() + 60_000).toISOString();
    store.proposals.set("prop-002", { ...p, path: "travel/Note ten", created_at: later });
    publish(proposed("prop-002"));
    if (reloaded) {
      await waitFor(() => expect(button()).toHaveAccessibleName("Notifications, 1 new"));
      reload();
      ({ history } = renderBar());
    }
    if (queue) {
      render(() => <ReviewingPanel />);
      expect(
        await screen.findByText(/^Declined 1 proposal into a private folder/, undefined, {
          timeout: 5000,
        }),
      ).toBeInTheDocument();
    } else if (by === "this tab") await transport.proposals.list("pending");
    // Another tab declined it: this one's list never sees it waiting.
    else await transport.proposals.reject("prop-002", {});
    await waitFor(() => expect(button()).toHaveAccessibleName(bell));

    fireEvent.click(button());
    const link = await screen.findByRole("link", {
      name: /^Declined 1 proposal into a private folder: travel\/Note ten/,
    });
    expect(screen.queryByText(/proposal from/)).toBeNull();
    fireEvent.click(link);
    await waitFor(() => expect(history.get()).toBe("/reviewing/history"));
  });

  it("points the bell at its list only while the list is open", async () => {
    renderBar();
    expect(button()).not.toHaveAttribute("aria-controls");
    fireEvent.click(button());
    const panel = await screen.findByTestId("notices-panel");
    expect(button()).toHaveAttribute("aria-controls", panel.id);
  });

  it("shows no notices while they are turned off", async () => {
    setNoticesEnabled(false);
    renderBar();
    publish(proposed("prop_1"));
    expect(screen.queryByRole("button", { name: /^Notifications/ })).toBeNull();
    setNoticesEnabled(true);
    // What arrived while off is not kept.
    fireEvent.click(await screen.findByRole("button", { name: "Notifications" }));
    expect(await screen.findByText(/^Nothing new from your agents\./)).toBeInTheDocument();
  });

  // A reload unloads the page without its cleanup, so what this tab kept is
  // still there for the page that loads next. The bell's count came back at
  // nothing. Kept for the account it was heard for only.
  it.each([
    { who: "the same account", bell: "Notifications, 1 new" },
    { who: "another account", bell: "Notifications" },
  ])("after a reload, shows what was new for $who", async ({ who, bell }) => {
    sessionStore.signIn(null, "acct-one");
    renderBar();
    publish(proposed("prop_1"));
    await waitFor(() => expect(button()).toHaveAccessibleName("Notifications, 1 new"));
    reload();
    if (who === "another account") sessionStore.signIn(null, "acct-other");

    renderBar();
    await waitFor(() => expect(button()).toHaveAccessibleName(bell));
  });

  // Every tab of the browser shows the same bell. Tabs hear the same events,
  // each with the server's id, so one both heard counts once; what one tab
  // heard, read or cleared, the others show at once.
  it.each([
    {
      what: "a notice another tab heard",
      hereFirst: false,
      other: [{ kind: "connected", count: 1, unread: true }],
      bell: "Notifications, 1 new",
      says: "Claude Code (dev) connected",
    },
    {
      what: "a notice another tab read",
      hereFirst: true,
      other: [{ kind: "proposal", count: 1, unread: false }],
      bell: "Notifications",
      says: "1 proposal from Claude Code (dev)",
    },
    {
      what: "an event both tabs heard",
      hereFirst: false,
      other: [{ kind: "proposal", count: 1, unread: true }],
      bell: "Notifications, 1 new",
      says: "1 proposal from Claude Code (dev)",
    },
    {
      what: "a list another tab cleared",
      hereFirst: true,
      other: null,
      bell: "Notifications",
      says: null,
    },
  ])("shows the same as the other tabs: $what", async ({ hereFirst, other, bell, says }) => {
    sessionStore.signIn(null, "acct-one");
    renderBar();
    await waitFor(() => expect(button()).toBeInTheDocument());
    // This tab hears event 5, a proposal, before or after the other tab says
    // what it kept; the other tab heard it too when it kept a proposal.
    const hearHere = () => publish(proposed("prop_1"), undefined, { history: false, eventId: 5 });
    const heardThere = other?.some((n) => n.kind === "proposal") ? [5] : [];
    if (hereFirst) {
      hearHere();
      await waitFor(() => expect(button()).toHaveAccessibleName("Notifications, 1 new"));
      anotherTabKept(other, heardThere);
    } else {
      anotherTabKept(other, heardThere);
      if (heardThere.length > 0) hearHere();
    }
    await waitFor(() => expect(button()).toHaveAccessibleName(bell));
    fireEvent.click(button());
    if (says === null) {
      expect(await screen.findByText(/^Nothing new from your agents\./)).toBeInTheDocument();
      return;
    }
    const list = await screen.findByRole("list", { name: "Notifications" });
    expect(
      within(list)
        .getAllByRole("link")
        .map((a) => a.textContent),
    ).toEqual([expect.stringContaining(says)]);
  });

  // The bell is shared for as long as the session that heard it: a lock, a
  // sign-out or Forget ends it in every tab. An idle lock ends it only in the
  // tab that went idle, unless no other tab shows it. A page opened with no
  // tab of the session left (after a browser closed, or a session that ended
  // without a lock) does not bring back what that session heard.
  it.each([
    {
      ends: "a lock",
      otherTab: true,
      end: () => endSession({ keepImport: true, reason: "locked" }),
      kept: false,
    },
    { ends: "a sign-out", otherTab: true, end: () => endSession(), kept: false },
    {
      ends: "an idle lock while another tab shows the bell",
      otherTab: true,
      end: () => endSession({ keepImport: true, idle: true, reason: "idle" }),
      kept: true,
    },
    {
      ends: "an idle lock in the last tab",
      otherTab: false,
      end: () => endSession({ keepImport: true, idle: true, reason: "idle" }),
      kept: false,
    },
    { ends: "the last tab closing", otherTab: false, end: () => cleanup(), kept: false },
    { ends: "this tab closing", otherTab: true, end: () => cleanup(), kept: true },
  ])("after $ends, the shared bell is kept: $kept", async ({ otherTab, end, kept }) => {
    sessionStore.signIn(null, "acct-one");
    if (otherTab) anotherTabOpen();
    renderBar();
    publish(proposed("prop_1"));
    await waitFor(() => expect(button()).toHaveAccessibleName("Notifications, 1 new"));
    end();
    // A new tab, opened afterwards on the same account.
    sessionStorage.clear();
    cleanup();
    sessionStore.signIn(null, "acct-one");
    await unlockForTest();
    renderBar();
    await waitFor(() =>
      expect(button()).toHaveAccessibleName(kept ? "Notifications, 1 new" : "Notifications"),
    );
    // And stays that way once the page has looked for other tabs.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(button()).toHaveAccessibleName(kept ? "Notifications, 1 new" : "Notifications");
  });

  it("clears the list", async () => {
    renderBar();
    publish(proposed("prop_1"));
    fireEvent.click(button());
    await screen.findByText(/1 proposal from/);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(await screen.findByText(/^Nothing new from your agents\./)).toBeInTheDocument();
    // The Clear button is gone with the list, so focus goes back to the bell.
    expect(document.activeElement).toBe(button());
  });

  // The list holds what is new in this session; a decline names a note, so
  // it is not kept over a reload. What agents did before is in History, and
  // the empty list says so.
  it("points an empty list at History", async () => {
    const { history } = renderBar();
    fireEvent.click(button());
    fireEvent.click(await screen.findByRole("link", { name: "History" }));
    await waitFor(() => expect(history.get()).toBe("/reviewing/history"));
    expect(screen.queryByTestId("notices-panel")).toBeNull();
  });
});

describe("the notice of paid time ending", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const daysOn = (n: number) => new Date(Date.now() + n * DAY).toISOString();
  const paidUntil = (at: string): BillingSummary => ({
    ...neverPaid,
    plan: Date.parse(at) > Date.now() ? "paid" : "free",
    paid_through_at: at,
  });

  const settle = () => vi.advanceTimersByTimeAsync(0);
  const notice = () => screen.queryByRole("link", { name: /^Your paid time/ });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T09:00:00Z"));
  });

  afterEach(() => vi.useRealTimers());

  /** Open the app and the list. */
  async function openList() {
    const app = renderBar();
    await settle();
    fireEvent.click(button());
    await settle();
    return app;
  }

  it.each([
    ["8 days before the end", () => paidUntil(daysOn(8)), null],
    ["7 days before", () => paidUntil(daysOn(7)), "ends"],
    ["3 days before, with the real date", () => paidUntil(daysOn(3)), "ends"],
    ["once it has ended", () => paidUntil(daysOn(0)), "ended"],
    ["29 days after", () => paidUntil(daysOn(-29)), "ended"],
    ["30 days after, when the history grace is over", () => paidUntil(daysOn(-30)), null],
    ["for an account that never paid", () => neverPaid, null],
    [
      "where plans are off",
      () => ({ ...paidUntil(daysOn(3)), enabled: false, limits: false }),
      null,
    ],
    ["before payments open", () => ({ ...paidUntil(daysOn(3)), enabled: false }), "ends"],
    // The server's clock decides: this one may be wrong.
    [
      "past the end by this clock only",
      () => ({ ...paidUntil(daysOn(-1)), plan: "paid" as const }),
      "ends",
    ],
  ])("%s", async (_when, now, says) => {
    summary = now();
    await openList();
    if (!says) {
      expect(notice()).toBeNull();
      return;
    }
    const date = shortDate(summary.paid_through_at as string);
    expect(notice()).toHaveTextContent(`Your paid time ${says} on ${date}.`);
    expect(notice()).toHaveAttribute("href", "/settings#plan");
  });

  it("is new until read, then not shown again in this browser for that end date", async () => {
    summary = paidUntil(daysOn(3));
    const unread = renderBar();
    await settle();
    expect(button()).toHaveAccessibleName("Notifications, 1 new");
    unread.unmount();

    const read = await openList();
    expect(notice()).toBeInTheDocument();
    expect(button()).toHaveAccessibleName("Notifications");
    read.unmount();

    const again = await openList();
    expect(notice()).toBeNull();
    again.unmount();

    summary = paidUntil(daysOn(5));
    await openList();
    expect(notice()).toBeInTheDocument();
  });

  it("follows the end while the app stays open, and goes when time is added", async () => {
    const end = daysOn(8);
    summary = paidUntil(end);
    await openList();
    expect(notice()).toBeNull();

    await vi.advanceTimersByTimeAsync(DAY);
    expect(notice()).toHaveTextContent(/time ends on/);

    // The server has the end passed; the app asks for itself.
    summary = { ...summary, plan: "free" };
    await vi.advanceTimersByTimeAsync(7 * DAY);
    expect(screen.getAllByRole("link", { name: /^Your paid time/ })).toEqual([notice()]);
    expect(notice()).toHaveTextContent(/time ended on/);

    summary = paidUntil(daysOn(60));
    refreshBillingSummary();
    await settle();
    expect(notice()).toBeNull();
  });
});

describe("the announcement", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const from = Date.parse(ANNOUNCEMENT.effectiveFrom);
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const shown = () => screen.queryByRole("region", { name: ANNOUNCEMENT.title });
  const dismiss = () => fireEvent.click(screen.getByRole("button", { name: /^Dismiss/ }));

  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(from - 5 * DAY);
  });

  afterEach(() => vi.useRealTimers());

  async function openBell() {
    const app = renderBar();
    await settle();
    fireEvent.click(button());
    return app;
  }

  it.each([
    { when: "before it takes effect", days: -5, limits: true, bell: "Notifications, 1 new" },
    { when: "for some weeks after", days: 27, limits: true, bell: "Notifications, 1 new" },
    { when: "no longer after that", days: 28, limits: true, bell: "Notifications" },
    { when: "never on a server without plans", days: -5, limits: false, bell: "Notifications" },
  ])("shows $when", async ({ days, limits, bell }) => {
    vi.setSystemTime(from + days * DAY);
    summary = { ...neverPaid, limits };
    await openBell();
    // Opening the list is not dismissing it, so the count stays.
    expect(button()).toHaveAccessibleName(bell);
    expect(shown() !== null).toBe(bell !== "Notifications");
  });

  it("stays dismissed on this device, without naming it in storage", async () => {
    const first = await openBell();
    dismiss();
    expect(shown()).toBeNull();
    expect(document.activeElement).toBe(button());
    first.unmount();

    await openBell();
    expect(shown()).toBeNull();
    expect(JSON.stringify({ ...localStorage })).not.toContain(ANNOUNCEMENT.id);
  });

  it("shows, and can be dismissed, where storage is refused", async () => {
    const refuse = () => {
      throw new DOMException("refused", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refuse);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refuse);
    await openBell();
    expect(shown()).toBeInTheDocument();
    dismiss();
    expect(shown()).toBeNull();
  });

  it("shows while notices of agents' work are turned off", async () => {
    setNoticesEnabled(false);
    await openBell();
    expect(shown()).toBeInTheDocument();
    // Nothing was listening, so nothing is said of agents.
    expect(screen.queryByText(/^Nothing new/)).toBeNull();
    dismiss();
    // The bell goes too, so focus moves to the control beside it.
    expect(screen.queryByRole("button", { name: /^Notifications/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Search or run a command" })).toHaveFocus();
  });
});

describe("the notice of a newer bridge", () => {
  const TITLE = "A newer bridge is available";
  const shown = () => screen.queryByRole("region", { name: TITLE });
  const dismiss = (title: string) =>
    fireEvent.click(screen.getByRole("button", { name: `Dismiss: ${title}` }));
  const setBridge = (over: Partial<FakePairing>) =>
    store.pairings.set("pair-001", {
      ...(store.pairings.get("pair-001") as FakePairing),
      client_version: "0.0.9",
      ...over,
    });
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

  /** Render the bar, let the bridges be read, and open the bell if it is there. */
  async function openBell() {
    const app = renderBar();
    await new Promise((r) => setTimeout(r, 10));
    const bell = screen.queryByRole("button", { name: /^Notifications/ });
    if (bell) fireEvent.click(bell);
    return app;
  }

  it.each<[string, Partial<FakePairing>, boolean]>([
    ["an older bridge", {}, true],
    ["the latest bridge", { client_version: BRIDGE_VERSION }, false],
    ["a build after the latest", { client_version: "99.0.0" }, false],
    ["a bridge that has reported no version", { client_version: undefined }, false],
    ["a disconnected bridge", { revoked_at: daysAgo(1) }, false],
    ["a bridge not used for a month", { last_used_at: daysAgo(31) }, false],
    ["a bridge named with hidden marks", { label: "Claude\u202E  Code\u200B (dev)" }, true],
  ])("for %s", async (_, over, says) => {
    setBridge(over);
    await openBell();
    expect(shown() !== null).toBe(says);
    // Opening the list is not dismissing it, so the count stays.
    expect(button()).toHaveAccessibleName(says ? "Notifications, 1 new" : "Notifications");
    if (says) expect(shown()?.textContent).toContain("Claude Code (dev) is on");
  });

  it.each([
    { notices: "on", focused: () => button() },
    {
      notices: "off",
      focused: () => screen.getByRole("button", { name: "Search or run a command" }),
    },
  ])("goes, and leaves focus in the bar, once the bridge updated and the page is looked at again, notices $notices", async ({
    notices,
    focused,
  }) => {
    setNoticesEnabled(notices === "on");
    setBridge({});
    await openBell();
    within(shown() as HTMLElement)
      .getByRole("button", { name: "Copy update prompt" })
      .focus();
    setBridge({ client_version: BRIDGE_VERSION });
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(shown()).toBeNull());
    expect(focused()).toHaveFocus();
  });

  it("comes for a bridge taken up again while the page is open", async () => {
    setBridge({ last_used_at: daysAgo(31) });
    await openBell();
    fireEvent.click(button());
    setBridge({ last_used_at: daysAgo(0) });
    // Opening the list reads the bridges again.
    fireEvent.click(button());
    await waitFor(() => expect(shown()).toBeInTheDocument());
  });

  it("stays dismissed on this device, without saying so readably in storage", async () => {
    setBridge({});
    const first = await openBell();
    dismiss(TITLE);
    expect(shown()).toBeNull();
    expect(button()).toHaveFocus();
    first.unmount();
    await openBell();
    expect(shown()).toBeNull();
    expect(JSON.stringify({ ...localStorage })).not.toContain(BRIDGE_VERSION);
  });

  it("shows beside the announcement while notices of agents' work are off", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(ANNOUNCEMENT.effectiveFrom));
    applyDismissedAnnouncement("an earlier one");
    setNoticesEnabled(false);
    setBridge({ last_used_at: daysAgo(1) });
    await openBell();
    expect(button()).toHaveAccessibleName("Notifications, 2 new");
    dismiss(TITLE);
    expect(button()).toHaveFocus();
    dismiss(ANNOUNCEMENT.title);
    // The bell goes with the last of them, so focus moves beside it.
    expect(screen.queryByRole("button", { name: /^Notifications/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Search or run a command" })).toHaveFocus();
  });
});

describe("a key change left owed after a disconnect", () => {
  const TITLE = "Disconnecting a bridge is not finished";
  const shown = () => screen.queryByRole("region", { name: TITLE });
  const MINUTE = 60_000;
  const refused = new Error("A bridge you did not approve.");
  let owed: MockInstance<typeof transport.bridges.keyChangeOwed>;
  let finish: MockInstance<typeof transport.bridges.finishKeyChange>;

  beforeEach(() => {
    vi.useFakeTimers();
    owed = vi.spyOn(transport.bridges, "keyChangeOwed").mockResolvedValue(true);
    finish = vi.spyOn(transport.bridges, "finishKeyChange").mockResolvedValue();
  });
  afterEach(() => vi.useRealTimers());

  const comeBack = () => document.dispatchEvent(new Event("visibilitychange"));
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it("is finished soon after unlock, and once a bridge is disconnected elsewhere, with nothing said", async () => {
    renderBar();
    await pass(5000);
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenLastCalledWith({ accepts: [] });

    await pass(5 * MINUTE);
    publish({ type: "bridge.disconnected", bridge_id: "pair-001" });
    await pass(MINUTE);
    expect(finish).toHaveBeenCalledTimes(2);
    expect(shown()).toBeNull();
  });

  it.each([
    ["nothing is owed", () => owed.mockResolvedValue(false)],
    ["the look itself fails", () => owed.mockRejectedValue(new TypeError("Failed to fetch"))],
  ])("tries nothing and says nothing when %s", async (_, arrange) => {
    arrange();
    renderBar();
    await pass(5000);
    comeBack();
    await pass(5 * MINUTE);
    expect(finish).not.toHaveBeenCalled();
    expect(button()).toHaveAccessibleName("Notifications");
  });

  it("a try that fails is not repeated until the person comes back, and then ever more slowly", async () => {
    finish.mockRejectedValue(refused);
    renderBar();
    await pass(120 * MINUTE);
    expect(finish).toHaveBeenCalledTimes(1);

    // Back every ten seconds for an hour: gaps of 2, 4, 8, 16 and 32 minutes.
    for (let i = 0; i < 360; i++) {
      comeBack();
      await pass(10_000);
    }
    expect(finish.mock.calls.length).toBeLessThanOrEqual(6);
    expect(finish.mock.calls.length).toBeGreaterThan(2);
  });

  it.each([
    true,
    false,
  ])("says why it did not finish, with a button that does, notices on: %s", async (on) => {
    setNoticesEnabled(on);
    finish.mockRejectedValue(refused);
    renderBar();
    await pass(5000);
    fireEvent.click(button());
    expect(shown()).toHaveTextContent(refused.message);

    // The button accepts the check it shows, and a different one is shown next.
    const press = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Finish it" }));
      await pass(0);
    };
    for (const [check, accepted] of [
      ["new_device", []],
      ["filed_behind", ["new_device"]],
    ] as const) {
      finish.mockRejectedValue(personRefusal(`Look at ${check}`, { check }));
      await press();
      expect(finish).toHaveBeenLastCalledWith({ accepts: accepted });
      expect(shown()).toHaveTextContent(`Look at ${check}`);
    }
    finish.mockResolvedValue();
    await press();
    expect(finish).toHaveBeenLastCalledWith({ accepts: ["filed_behind"] });
    expect(shown()).toBeNull();

    // One that fails later is news, though this one was dismissed.
    const failAgain = async () => {
      publish({ type: "bridge.disconnected", bridge_id: "pair-001" });
      await pass(2 * MINUTE);
    };
    finish.mockRejectedValue(refused);
    await failAgain();
    if (!shown()) fireEvent.click(button());
    fireEvent.click(screen.getByRole("button", { name: `Dismiss: ${TITLE}` }));
    expect(shown()).toBeNull();
    finish.mockResolvedValue();
    await failAgain();
    finish.mockRejectedValue(refused);
    await failAgain();
    if (!shown()) fireEvent.click(button());
    expect(shown()).toHaveTextContent(refused.message);
  });
});
