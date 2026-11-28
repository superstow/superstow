/**
 * In-app notices in the top bar: a badge and a short list, fed by the event
 * stream, naming the bridge and a count. Driven through the in-memory bus the
 * test build's realtime subscribes to.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TopBar } from "@/components/chrome/TopBar";
import { WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import type { WsEvent } from "@/lib/api/types";
import { _resetNoticesForTests, setNoticesEnabled } from "@/lib/notices/store";
import { _resetPendingCountForTests } from "@/lib/proposals/pending-count";
import { publish } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { type FakePairing, seed, store } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi } from "../../../support/workspace-ui";

beforeEach(async () => {
  // Following a notice link scrolls to its hash, which jsdom cannot do.
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  localStorage.clear();
  sessionStore.signOut();
  seed();
  _resetPendingCountForTests();
  _resetNoticesForTests();
  await unlockForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStore.signOut();
  lockForTest();
  localStorage.clear();
});

function renderBar() {
  const history = createMemoryHistory();
  history.set({ value: "/welcome" });
  render(() => (
    <MemoryRouter history={history}>
      <Route
        path="*"
        component={() => (
          <WorkspaceUiProvider value={createWorkspaceUi()}>
            <TopBar statusRef={() => {}} />
          </WorkspaceUiProvider>
        )}
      />
    </MemoryRouter>
  ));
  return { history };
}

/** A bridge proposes something; the seed names `pair-001` "Claude Code (dev)". */
const proposed = (id: string, bridge = "pair-001"): WsEvent =>
  ({
    type: "proposal.created",
    bridge_id: bridge,
    proposal: { proposal_id: id, status: "pending" },
  }) as unknown as WsEvent;

const button = () => screen.getByRole("button", { name: /^Notices/ });

describe("Notices", () => {
  it("shows nothing new until a bridge does something", () => {
    renderBar();
    expect(button()).toHaveAccessibleName("Notices");
  });

  it("folds a burst of proposals into one notice naming the bridge and a count", async () => {
    renderBar();
    publish(proposed("prop_1"));
    publish(proposed("prop_2"));
    publish(proposed("prop_3"));
    await waitFor(() => expect(button()).toHaveAccessibleName("Notices, 1 new"));

    fireEvent.click(button());
    const list = await screen.findByRole("list", { name: "Notices" });
    await waitFor(() =>
      expect(within(list).getByText("3 proposals from Claude Code (dev)")).toBeInTheDocument(),
    );
    // Opening the list is reading it.
    expect(button()).toHaveAccessibleName("Notices");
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
    expect(await screen.findByText("Nothing new from your agents.")).toBeInTheDocument();
    expect(button()).toHaveAccessibleName("Notices");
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
    await waitFor(() => expect(button()).toHaveAccessibleName("Notices, 1 new"));
    // The list is opened only once the name has arrived: opening it re-reads
    // the names itself, which this test is not about.
    await waitFor(() =>
      expect(screen.getByTestId("notices-announce")).toHaveTextContent("1 proposal from dev-vps"),
    );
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
    expect(screen.queryByRole("button", { name: /^Notices/ })).toBeNull();
    setNoticesEnabled(true);
    // What arrived while off is not kept.
    fireEvent.click(await screen.findByRole("button", { name: "Notices" }));
    expect(await screen.findByText("Nothing new from your agents.")).toBeInTheDocument();
  });

  it("clears the list", async () => {
    renderBar();
    publish(proposed("prop_1"));
    fireEvent.click(button());
    await screen.findByText(/1 proposal from/);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(await screen.findByText("Nothing new from your agents.")).toBeInTheDocument();
    // The Clear button is gone with the list, so focus goes back to the bell.
    expect(document.activeElement).toBe(button());
  });
});
