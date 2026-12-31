/**
 * Integration test: render ReviewingPanel against the seeded fake transport,
 * exercise pending + history views, the body-read path, empty state, the
 * no-key unauthorised redirect, and the accept/undo action loop.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { createRoot, Suspense } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { NoteTabs } from "@/components/chrome/NoteTabs";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { createToastStack } from "@/components/primitives/Toast";
import { DEFAULT_FILTER_STATE } from "@/components/reviewing/FilterBar";
import { carryToQueue } from "@/components/reviewing/left-note";
import { HISTORY_LIMIT, ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { resetReviewFilter, setReviewFilter } from "@/components/reviewing/review-filter";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Proposal } from "@/lib/api/types";
import { _resetShortcutRegistryForTests } from "@/lib/keyboard/registry";
import {
  _resetNotesStoreForTests,
  createNotesStore,
  enableNotesOnClient,
  refetchNotes,
} from "@/lib/notes/store";
import { _resetKeyMovesForTests } from "@/lib/proposals/key-moved";
import { projectProposals } from "@/lib/proposals/proposal-data";
import { pendingProposals } from "@/lib/proposals/store";
import { _resetMockBusForTests, publish } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { createTabChannel } from "@/lib/session/other-tabs";
import { transport } from "@/lib/transport";
import {
  moveSharedKey,
  nowIso,
  SEED_ACCOUNT_ID,
  seed,
  store,
} from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";

/**
 * Arrange history out of band: flip a seeded proposal to a resolved state by
 * poking the store (status + resolved_at). We are simulating history, not
 * testing the accept flow.
 */
function resolveInStore(proposalId: string, status: "accepted" | "rejected" | "dismissed"): void {
  const proposal = store.proposals.get(proposalId);
  if (!proposal) throw new Error(`seed is missing ${proposalId}`);
  proposal.status = status;
  proposal.resolved_at = nowIso();
}

beforeEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetKeyMovesForTests();
  _resetShortcutRegistryForTests();
  _resetMockBusForTests();
  _resetNotesStoreForTests();
  resetReviewFilter();
  seed();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetShortcutRegistryForTests();
  _resetMockBusForTests();
  _resetNotesStoreForTests();
  vi.restoreAllMocks();
});

describe("ReviewingPanel — pending", () => {
  it("decrypts and lists the seeded pending proposals", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(
      screen.getByRole("heading", { name: /Proposed new note: error handling spec/ }),
    ).toBeInTheDocument();
    const cards = screen.getAllByTestId("proposal-card");
    expect(cards.length).toBe(3);
  });

  // An edit's card showed the top of the note it would make, so what the
  // agent wanted changed could only be seen by opening it. It shows the
  // changed lines, the note's and the agent's apart: in the queue against the
  // note as it is now, as accepting would land; in History against the
  // version the agent read, since the note it changed holds its words now.
  it.each([
    { view: "queue", now: "Season from tab two.", read: undefined, yours: "Season from tab two." },
    {
      view: "history",
      now: "Season with salt.",
      read: "Season to taste.",
      yours: "Season to taste.",
    },
  ])("an edit's card shows the lines it changes in the $view", async ({
    view,
    now,
    read,
    yours,
  }) => {
    await unlockForTest();
    const note = store.notes.get("note-002");
    if (!note) throw new Error("seed note note-002 is missing");
    store.notes.set("note-002", {
      ...note,
      body: `# Mock\n\nKeep this.\n${now}`,
      ...(read
        ? {
            versions: [
              {
                snapshot_id: "snap-read",
                body: `# Mock\n\nKeep this.\n${read}`,
                created_at: nowIso(),
              },
            ],
          }
        : {}),
    });
    const p = store.proposals.get("prop-001");
    if (!p) throw new Error("seed proposal prop-001 is missing");
    store.proposals.set("prop-001", {
      ...p,
      path: "decisions/mock-layer",
      body: "# Mock\n\nKeep this.\nSeason with salt.",
      ...(read ? { base_snapshot_id: "snap-read" } : {}),
    });
    if (view === "history") resolveInStore("prop-001", "accepted");
    render(() => <ReviewingPanel view={view === "history" ? "history" : "pending"} />);
    const card = (
      await screen.findByRole("heading", { name: "mock-layer" }, { timeout: 5000 })
    ).closest("li") as HTMLElement;
    expect(await within(card).findByRole("group", { name: "Yours" })).toHaveTextContent(yours);
    expect(within(card).getByRole("group", { name: "Agent's" })).toHaveTextContent(
      "Season with salt.",
    );
    expect(card).not.toHaveTextContent("Keep this.");
  });

  it("renders the empty state when no proposals are pending", async () => {
    await unlockForTest();
    // Pre-resolve all seeded proposals in the store so the list comes
    // back empty for the pending view.
    resolveInStore("prop-001", "accepted");
    resolveInStore("prop-002", "dismissed");
    resolveInStore("prop-003", "dismissed");
    render(() => <ReviewingPanel />);
    await waitFor(() => expect(screen.getByTestId("empty-queue")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.getByText(/No proposals waiting on you/)).toBeInTheDocument();
  });

  // The filter is kept from an earlier visit with its bar closed, so a queue
  // it empties must say so and offer the way out, never "all clear".
  it("a kept filter that hides every waiting proposal says so, and Clear filter shows them", async () => {
    await unlockForTest();
    resolveInStore("prop-002", "dismissed");
    setReviewFilter({ ...DEFAULT_FILTER_STATE, badges: new Set(["new"]) });
    render(() => <ReviewingPanel />);
    await screen.findByText("2 proposals hidden by your filter", undefined, { timeout: 5000 });
    expect(screen.queryByTestId("empty-queue")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(await screen.findAllByTestId("proposal-card")).toHaveLength(2);
  });

  it("drops a kept source filter for a bridge no longer listed", async () => {
    await unlockForTest();
    setReviewFilter({ ...DEFAULT_FILTER_STATE, sources: new Set(["bridge-that-is-gone"]) });
    render(() => <ReviewingPanel />);
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });
  });

  it("calls onUnauthorized when no content key is loaded", () => {
    const onUnauthorized = vi.fn();
    render(() => <ReviewingPanel onUnauthorized={onUnauthorized} />);
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  // The key is still in memory, but the server session behind it has ended
  // (revoked elsewhere, or expired): the list answers 401.
  it("sends an ended session to sign in instead of taking the page down", async () => {
    await unlockForTest();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(transport.proposals, "list").mockRejectedValue(
      new ApiErrorResponse(401, { code: "not_authenticated", message: "invalid session" }),
    );
    const onUnauthorized = vi.fn();
    render(() => (
      <RouteErrorBoundary>
        <ReviewingPanel onUnauthorized={onUnauthorized} />
      </RouteErrorBoundary>
    ));
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(screen.queryByText("This page stopped working.")).toBeNull();
  });

  it("says it could not load proposals when the first list read fails", async () => {
    await unlockForTest();
    vi.spyOn(transport.proposals, "list").mockRejectedValue(new Error("502"));
    render(() => (
      <RouteErrorBoundary>
        <ReviewingPanel />
      </RouteErrorBoundary>
    ));
    await screen.findByText("Couldn't load proposals.", undefined, { timeout: 5000 });
    expect(screen.queryByText("This page stopped working.")).toBeNull();
  });

  it("keeps the queue when a refetch fails, for the list or the pairings", async () => {
    await unlockForTest();
    render(() => (
      <RouteErrorBoundary>
        <ReviewingPanel />
      </RouteErrorBoundary>
    ));
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });

    for (const failing of [
      vi.spyOn(transport.proposals, "list"),
      vi.spyOn(transport.bridges, "list"),
    ]) {
      failing.mockRejectedValue(new Error("502"));
      publish({ type: "resync" });
      await waitFor(() => expect(failing).toHaveBeenCalled());
      await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3));
      expect(screen.queryByText("Couldn't load proposals.")).toBeNull();
      expect(screen.queryByText("This page stopped working.")).toBeNull();
      failing.mockRestore();
    }
  });
});

describe("ReviewingPanel — notes that landed outside a trusted folder", () => {
  const landed = {
    note_id: "note_landed01",
    path: "journal/2026-10-29",
    frontmatter: {},
    structure: null,
    created_at: nowIso(),
    updated_at: nowIso(),
    deleted_at: null,
    origin: { pairing_id: "pair_bridge" },
    landed_outside_trusted: true as const,
  };

  it("lists one with Keep and Remove, and Remove moves it to the trash", async () => {
    await unlockForTest();
    const list = transport.notes.list.bind(transport.notes);
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      landed,
    ]);
    const keep = vi.spyOn(transport.notes, "keep").mockResolvedValue();
    const trash = vi.spyOn(transport.notes, "delete").mockResolvedValue();
    const purge = vi.spyOn(transport.notes, "purge");
    render(() => <ReviewingPanel />);
    const card = await screen.findByTestId("landed-outside-card", undefined, { timeout: 5000 });
    expect(within(card).getByText("landed outside a trusted folder")).toBeInTheDocument();
    expect(within(card).getByTestId("landed-outside-path").textContent).toBe("journal/2026-10-29");

    fireEvent.click(within(card).getByRole("button", { name: "Keep" }));
    await waitFor(() => expect(keep).toHaveBeenCalledWith("note_landed01"));
    // The list is read again after Keep, so the card is a new element.
    const remove = await waitFor(() => {
      const button = within(screen.getByTestId("landed-outside-card")).getByRole("button", {
        name: "Remove",
      });
      expect(button).not.toBeDisabled();
      return button;
    });
    fireEvent.click(remove);
    await waitFor(() => expect(trash).toHaveBeenCalledWith("note_landed01"));
    expect(purge).not.toHaveBeenCalled();
  });

  it.each([
    { mine: ["note_mine"], links: ["Open yours"] },
    { mine: ["note_mine", "note_mine2"], links: ["Open yours (1)", "Open yours (2)"] },
  ])("says when an agent's note has the name of $mine.length private, and Remove takes the agent's", async ({
    mine,
    links,
  }) => {
    await unlockForTest();
    const { landed_outside_trusted: _, ...trusted } = landed;
    vi.spyOn(transport.notes, "list").mockResolvedValue([
      { ...trusted, path: "journal/Diary", same_path: "agents" },
      ...mine.map((note_id) => ({
        ...trusted,
        note_id,
        path: "journal/diary",
        same_path: "private" as const,
      })),
    ]);
    const trash = vi.spyOn(transport.notes, "delete").mockResolvedValue();
    renderRouted(() => <ReviewingPanel />, "/reviewing");
    const card = await screen.findByTestId("same-name-card", undefined, { timeout: 5000 });
    expect(card).toHaveTextContent("journal/Diary");
    const hrefs = links.map((name) =>
      within(card).getByRole("link", { name }).getAttribute("href"),
    );
    expect(hrefs).toEqual(mine.map((id) => `/notes/${id}`));
    fireEvent.click(within(card).getByRole("button", { name: "Remove the agent's" }));
    await waitFor(() => expect(trash).toHaveBeenCalledWith("note_landed01"));
  });

  it("175: one a bridge filed on an old key says so, with Remove only, in any folder", async () => {
    await unlockForTest();
    const list = transport.notes.list.bind(transport.notes);
    const { landed_outside_trusted: _, ...trusted } = landed;
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      { ...trusted, kept_behind: true as const },
    ]);
    const trash = vi.spyOn(transport.notes, "delete").mockResolvedValue();
    render(() => <ReviewingPanel />);
    const card = await screen.findByTestId("landed-outside-card", undefined, { timeout: 5000 });
    expect(within(card).getByTestId("kept-behind").textContent).toMatch(
      /is behind: this note is sealed under an older shared key.*Disconnect that bridge, and connect it again only if you still use it/,
    );
    expect(card.textContent).not.toMatch(/its folder is not trusted/);
    expect(within(card).queryByRole("button", { name: "Keep" })).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(trash).toHaveBeenCalledWith("note_landed01"));
  });

  it("marks one whose body cannot be opened as unreadable, with Remove only", async () => {
    await unlockForTest();
    const list = transport.notes.list.bind(transport.notes);
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      { ...landed, unreadable: true as const },
    ]);
    const trash = vi.spyOn(transport.notes, "delete").mockResolvedValue();
    render(() => <ReviewingPanel />);
    const card = await screen.findByTestId("landed-outside-card", undefined, { timeout: 5000 });
    expect(within(card).getByText("unreadable")).toBeInTheDocument();
    expect(card.textContent).toMatch(/If agents could read it, they still can/);
    expect(card.textContent).not.toMatch(/stays visible/);
    expect(within(card).queryByRole("button", { name: "Keep" })).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(trash).toHaveBeenCalledWith("note_landed01"));
  });

  it("lists a note of the person's own that cannot be opened, without saying a bridge filed it", async () => {
    await unlockForTest();
    const list = transport.notes.list.bind(transport.notes);
    const {
      landed_outside_trusted: _,
      origin: __,
      ...own
    } = landed as typeof landed & {
      origin?: unknown;
    };
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      { ...own, unreadable: true as const },
    ]);
    const trash = vi.spyOn(transport.notes, "delete").mockResolvedValue();
    render(() => <ReviewingPanel />);
    const card = await screen.findByTestId("landed-outside-card", undefined, { timeout: 5000 });

    expect(within(card).getByText("unreadable")).toBeInTheDocument();
    expect(within(card).queryByText("landed outside a trusted folder")).toBeNull();
    expect(within(card).queryByText("from")).toBeNull();
    expect(within(card).queryByRole("button", { name: "Keep" })).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(trash).toHaveBeenCalledWith("note_landed01"));
  });

  it("makes no promise about agents or saves for an unreadable note, and does not call an unknown place the root", async () => {
    await unlockForTest();
    const list = transport.notes.list.bind(transport.notes);
    const {
      landed_outside_trusted: _,
      origin: __,
      ...own
    } = landed as typeof landed & {
      origin?: unknown;
    };
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      { ...own, path: null, unreadable: true as const },
    ]);
    render(() => <ReviewingPanel />);
    const card = await screen.findByTestId("landed-outside-card", undefined, { timeout: 5000 });

    expect(card.textContent).toMatch(/If agents could read it, they still can/);
    expect(card.textContent).not.toMatch(/nothing new is written/);
    expect(within(card).getByTestId("landed-outside-path").textContent).toBe("no readable path");
  });

  it("137: says nothing about the folder of a bridge's note it cannot read", async () => {
    await unlockForTest();
    const list = transport.notes.list.bind(transport.notes);
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      { ...landed, path: null, unreadable: true as const },
    ]);
    render(() => <ReviewingPanel />);
    const card = await screen.findByTestId("landed-outside-card", undefined, { timeout: 5000 });

    expect(card.textContent).toMatch(/An agent added this note without review/);
    expect(card.textContent).toMatch(/cannot be opened here/);
    expect(card.textContent).toMatch(/If agents could read it, they still can/);
    expect(card.textContent).not.toMatch(/folder/);
    expect(within(card).queryByText("landed outside a trusted folder")).toBeNull();
    expect(within(card).getByText("unreadable")).toBeInTheDocument();
    expect(within(card).getByTestId("landed-outside-path").textContent).toBe("no readable path");
    expect(within(card).queryByRole("button", { name: "Keep" })).toBeNull();
    expect(within(card).getByRole("button", { name: "Remove" })).toBeInTheDocument();
  });

  it("Remove on one it cannot read does not promise the trash", async () => {
    await unlockForTest();
    const list = transport.notes.list.bind(transport.notes);
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      { ...landed, path: null, unreadable: true as const },
    ]);
    vi.spyOn(transport.notes, "delete").mockResolvedValue();
    render(() => <ReviewingPanel />);
    const card = await screen.findByTestId("landed-outside-card", undefined, { timeout: 5000 });

    fireEvent.click(within(card).getByRole("button", { name: "Remove" }));

    expect(await screen.findByTestId("toast")).toHaveTextContent("Removed.");
  });

  it("Remove on one it can read says where it went", async () => {
    await unlockForTest();
    const list = transport.notes.list.bind(transport.notes);
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      landed,
    ]);
    vi.spyOn(transport.notes, "delete").mockResolvedValue();
    render(() => <ReviewingPanel />);
    const card = await screen.findByTestId("landed-outside-card", undefined, { timeout: 5000 });

    fireEvent.click(within(card).getByRole("button", { name: "Remove" }));

    expect(await screen.findByTestId("toast")).toHaveTextContent("Moved to the trash.");
  });

  it("does not say the queue is empty while one waits", async () => {
    await unlockForTest();
    resolveInStore("prop-001", "accepted");
    resolveInStore("prop-002", "dismissed");
    resolveInStore("prop-003", "dismissed");
    const list = transport.notes.list.bind(transport.notes);
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      landed,
    ]);
    render(() => <ReviewingPanel />);
    await screen.findByTestId("landed-outside-card", undefined, { timeout: 5000 });
    expect(screen.queryByTestId("empty-queue")).toBeNull();
  });
});

describe("ReviewingPanel — history", () => {
  it("lists resolved proposals and not pending ones", async () => {
    await unlockForTest();
    resolveInStore("prop-001", "accepted");
    render(() => <ReviewingPanel view="history" />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    // prop-002 is still pending so it should not appear in history
    expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument();
  });

  it("drops an erased note's proposals, and reads nothing for any other change", async () => {
    await unlockForTest();
    // An edit of note-002, an edit of another note, and a new note's.
    for (const id of ["prop-001", "prop-002", "prop-003"]) resolveInStore(id, "accepted");
    const made = await transport.notes.createNote({ body: "made by an agent" });
    (store.proposals.get("prop-002") as { made_note_id?: string }).made_note_id = made.note_id;
    for (const row of store.proposals.values()) row.auto_accepted = row.target_note_id !== null;
    render(() => <ReviewingPanel view="history" />);
    renderRouted(() => <NoteTabs />, "/welcome");
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });
    const stays = screen.getByRole("heading", { name: /paragraph rewrite/ });
    const lists = vi.spyOn(transport.proposals, "list");
    const notes = vi.spyOn(transport.notes, "list");

    await transport.notes.delete("note-002");
    await waitFor(() => expect(notes).toHaveBeenCalledTimes(1));
    await notes.mock.results[0]?.value;
    expect(lists).not.toHaveBeenCalled();

    // A read that fails is owed until a later list of notes.
    lists.mockRejectedValueOnce(new TypeError("offline"));
    await transport.notes.purge("note-002");
    await waitFor(() => expect(lists).toHaveBeenCalledTimes(1));
    await transport.notes.purge(made.note_id);
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(1));
    // The card left is the one that was there: no reload, no lost place.
    expect(screen.getByRole("heading", { name: /paragraph rewrite/ })).toBe(stays);
    expect(lists).toHaveBeenCalledTimes(2);

    // When a reload failed, the list on screen is old: the next note to go
    // loads it again.
    lists.mockRejectedValueOnce(new TypeError("offline"));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(lists).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(1));
    await transport.notes.purge("note-001");
    await waitFor(() => expect(screen.queryByTestId("proposal-card")).toBeNull());
  });

  it("renders the history empty state when nothing is resolved", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel view="history" />);
    await waitFor(() => expect(screen.getByTestId("empty-queue")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.getByText(/Nothing here now/)).toBeInTheDocument();
  });

  it("shows a hint only on the card whose proposal read text the note no longer holds", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });
    // Only prop-003 was written against an older head of its note.
    const hinted = screen.getAllByTestId("proposal-hint");
    expect(hinted).toHaveLength(1);
    expect(hinted[0]?.closest("li")).toHaveTextContent(/will conflict on accept/);
  });

  it("does not render Accept/Discard buttons on history cards", async () => {
    await unlockForTest();
    resolveInStore("prop-001", "accepted");
    render(() => <ReviewingPanel view="history" />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(screen.queryByRole("button", { name: /Accept/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Discard/ })).not.toBeInTheDocument();
  });

  it("91: one resolved just now is at the top, however long ago it was made", async () => {
    await unlockForTest();
    const at = (id: string, made: string, resolved: string) => {
      const p = store.proposals.get(id);
      if (!p) throw new Error(`seed is missing ${id}`);
      p.status = "rejected";
      p.created_at = made;
      p.resolved_at = resolved;
    };
    at("prop-001", "2026-01-01T00:00:00Z", "2026-11-09T00:00:00Z");
    at("prop-003", "2026-06-01T00:00:00Z", "2026-07-01T00:00:00Z");
    render(() => <ReviewingPanel view="history" />);

    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(2), {
      timeout: 5000,
    });

    expect(screen.getAllByTestId("proposal-card")[0]).toHaveTextContent(/latency simulator/);
  });

  it("91: History says when it shows only the newest it keeps", async () => {
    await unlockForTest();
    const base = store.proposals.get("prop-001");
    if (!base) throw new Error("seed is missing prop-001");
    for (let i = 0; i < HISTORY_LIMIT; i++) {
      const id = `prop-h${i}`;
      store.proposals.set(id, {
        ...base,
        proposal_id: id,
        status: "dismissed",
        resolved_at: nowIso(),
      });
    }
    render(() => <ReviewingPanel view="history" />);

    expect(
      await screen.findByTestId("history-limit", undefined, { timeout: 5000 }),
    ).toHaveTextContent(/newest 200/);
  });

  it("91: History below the limit says nothing about one", async () => {
    await unlockForTest();
    resolveInStore("prop-001", "accepted");
    render(() => <ReviewingPanel view="history" />);
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(1), {
      timeout: 5000,
    });

    expect(screen.queryByTestId("history-limit")).toBeNull();
  });
});

describe("ReviewingPanel — action loop", () => {
  it("accept hides the card and surfaces an undo toast", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const latencyCard = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed addition: latency simulator/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    const acceptBtn = within(latencyCard).getByRole("button", { name: /^Accept$/ });
    fireEvent.click(acceptBtn);

    // Card vanishes optimistically.
    await waitFor(() =>
      expect(screen.queryByText(/Proposed addition: latency simulator/)).not.toBeInTheDocument(),
    );

    // Undo toast appears.
    const toast = await screen.findByTestId("toast");
    expect(toast).toHaveTextContent("Accepted.");
    expect(within(toast).getByRole("button", { name: "Undo" })).toBeInTheDocument();
  });

  // The card that goes takes the next one's buttons under the pointer, and a
  // toast that goes uncovers one. A click there was aimed at what went, unless
  // the person had time to look, moved to it, or used the keyboard (which a
  // click counts as none).
  const ACCEPT = { x: 60, y: 60 };
  it.each([
    { first: "Accept", next: "the second click of a double-click", detail: 2, acts: false },
    { first: "Discard", next: "the second click of a double-click", detail: 2, acts: false },
    { first: "Accept", next: "another click at once", acts: false },
    { first: "Accept", next: "a slow double-click", detail: 2, after: 1500, acts: false },
    { first: "Accept", next: "a second tap, a finger's width off", x: 92, acts: false },
    { first: "Accept", next: "a click there once it has settled", after: 1500, acts: true },
    { first: "Accept", next: "a quick click further down", y: 300, acts: true },
    { first: "Accept", next: "the keyboard, at once", detail: 0, acts: true },
    { first: "Dismiss", next: "the second click of a double-click", detail: 2, acts: false },
    { first: null, next: "a first tap as the list arrives", after: 0, acts: true },
  ])("$first, then $next: acts on the card there: $acts", async ({
    first,
    detail = 1,
    after = 100,
    x = ACCEPT.x,
    y = ACCEPT.y,
    acts,
  }) => {
    vi.useFakeTimers({ toFake: ["performance"] });
    onTestFinished(() => {
      vi.useRealTimers();
      Reflect.deleteProperty(document, "elementFromPoint");
    });
    await unlockForTest();
    renderRouted(() => (
      <WorkspaceShell>
        <ReviewingPanel />
      </WorkspaceShell>
    ));
    const cards = () => screen.queryAllByTestId("proposal-card").length;
    await waitFor(() => expect(cards()).toBe(3));
    // jsdom lays nothing out: the first card's button is always at one spot.
    const onTop = (name: string) => screen.getAllByRole("button", { name })[0] as HTMLElement;
    const under = first === "Discard" ? "Discard" : "Accept";
    Object.defineProperty(document, "elementFromPoint", {
      value: () => onTop(under),
      configurable: true,
    });
    const press = (target: HTMLElement, at: { x: number; y: number }, clicks: number) => {
      const init = { bubbles: true, cancelable: true, clientX: at.x, clientY: at.y };
      fireEvent(target, new MouseEvent("pointerdown", init));
      fireEvent(target, new MouseEvent("click", { ...init, detail: clicks }));
    };
    if (first === "Dismiss") {
      createToastStack().push({ message: "Over the card." });
      await screen.findByText("Over the card.");
    }
    if (first) {
      vi.advanceTimersByTime(5000);
      press(onTop(first), ACCEPT, 1);
    }
    const left = first === "Accept" || first === "Discard" ? 2 : 3;
    await waitFor(() => expect(cards()).toBe(left));
    vi.advanceTimersByTime(after);
    press(onTop(under), { x, y }, detail);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(cards()).toBe(acts ? left - 1 : left);
  });

  // The server does not send a tab the events for its own writes; clearing the
  // fake's bus once the explorer has listed stops its echo, as the server would.
  it("a new note accepted from the queue shows in the explorer in its folder", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "specs/error-handling" });

    const explorer = await createRoot(async (dispose) => {
      onTestFinished(dispose);
      const notes = createNotesStore();
      enableNotesOnClient();
      await vi.waitFor(() => expect(notes.listed()).toBe(true), { timeout: 3000 });
      return notes;
    });
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed new note: error handling spec/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    _resetMockBusForTests();
    expect(explorer.liveNotes().some((n) => n.path === "specs/error-handling")).toBe(false);

    fireEvent.click(within(card).getByRole("button", { name: /^Accept$/ }));

    await vi.waitFor(
      () => expect(explorer.liveNotes().some((n) => n.path === "specs/error-handling")).toBe(true),
      { timeout: 3000 },
    );
  });

  // With no reload: the list the drawer reads carries the agent that proposed
  // the note, and an undo takes the untouched note back out of it, even once
  // the person has left the queue.
  it("a new note accepted from the queue lists its agent as its origin, until an undo removes it", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "specs/error-handling" });
    const explorer = await createRoot(async (dispose) => {
      onTestFinished(dispose);
      const notes = createNotesStore();
      enableNotesOnClient();
      await vi.waitFor(() => expect(notes.listed()).toBe(true), { timeout: 3000 });
      return notes;
    });
    const accepted = () => explorer.liveNotes().find((n) => n.path === "specs/error-handling");
    const { unmount } = render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed new note: error handling spec/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    _resetMockBusForTests();

    fireEvent.click(within(card).getByRole("button", { name: /^Accept$/ }));

    await vi.waitFor(() => expect(accepted()?.origin?.pairing_id).toBe(p.pairing_id), {
      timeout: 3000,
    });
    const undo = await within(await screen.findByTestId("toast")).findByRole("button", {
      name: "Undo",
    });
    // The person opens the note: the queue goes, its Undo stays and still works.
    unmount();
    fireEvent.click(undo);
    await vi.waitFor(() => expect(accepted()).toBeUndefined(), { timeout: 3000 });
  });

  it("clicking Undo on the toast restores the card to the queue", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const latencyCard = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed addition: latency simulator/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(latencyCard).getByRole("button", { name: /^Accept$/ }));

    const undoBtn = await within(await screen.findByTestId("toast")).findByRole("button", {
      name: "Undo",
    });
    fireEvent.click(undoBtn);

    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });

  it("discard hides the card and shows the Discarded toast", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const card = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed new note: error handling spec/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^Discard$/ }));

    await waitFor(() =>
      expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument(),
    );
    expect(await screen.findByTestId("toast")).toHaveTextContent("Discarded.");
  });

  it("244: a discard that leaves a note an earlier accept made names it", async () => {
    await unlockForTest();
    vi.spyOn(transport.proposals, "dismiss").mockResolvedValue({
      noteId: "note-left",
      path: "inbox/left behind",
    });
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed new note: error handling spec/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );

    fireEvent.click(within(card).getByRole("button", { name: /^Discard$/ }));

    await waitFor(() =>
      expect(screen.getByTestId("toast-stack")).toHaveTextContent(
        /still in your notes, at inbox\/left behind/,
      ),
    );
  });

  // What the review editor says as it leaves shows in the queue: a note a
  // discard left, and an accept with the same Undo the queue's own offers.
  it.each([
    { carried: "left note", undo: false },
    { carried: "accept", undo: true },
  ])("the review editor's notice shows in the queue it leaves for ($carried)", async ({ undo }) => {
    await unlockForTest();
    if (undo) {
      const [item] = await projectProposals(
        (await transport.proposals.list("pending")).filter((p) => p.proposal_id === "prop-001"),
        [],
      );
      if (!item) throw new Error("seed proposal prop-001 is missing");
      await transport.proposals.accept(item);
      carryToQueue({
        kind: "resolved",
        message: "Accepted.",
        proposalId: "prop-001",
        undoUntil: Date.now() + 10_000,
      });
    } else carryToQueue({ kind: "left", message: "carried over" });

    render(() => <ReviewingPanel />);

    const toast = await screen.findByTestId("toast");
    expect(toast).toHaveTextContent(undo ? "Accepted." : "carried over");
    if (!undo) return;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    expect(
      await screen.findByText(/Proposed addition: latency simulator/, undefined, { timeout: 5000 }),
    ).toBeInTheDocument();
  });

  // Auto-dismiss behaviour lives in the Toast primitive's own test
  // suite — see tests/unit/components/primitives/Toast.test.tsx.
  // Mixing fake timers with the panel's real-async resource (Argon2id
  // derivation + mock fetch) is fragile; the toast primitive is the
  // honest place for the timing assertion.
});

describe("ReviewingPanel: proposals into a private folder", () => {
  it("names each one it declined, and keeps one that waited from before, marked", async () => {
    await unlockForTest();
    await transport.folders.settings.set("travel", "private");
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    const later = new Date(Date.now() + 60_000).toISOString();
    store.proposals.set("prop-002", { ...p, path: "travel/Note ten", created_at: later });
    store.proposals.set("prop-004", {
      ...p,
      proposal_id: "prop-004",
      path: "travel/Old plan",
      body: "Proposed before the folder went private",
      created_at: "2026-01-01T00:00:00.000Z",
    });

    render(() => <ReviewingPanel />);

    expect(
      await screen.findByText(
        "Declined 1 proposal into a private folder: travel/Note ten",
        undefined,
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    const kept = await screen.findByText(/Proposed before the folder went private/);
    expect(
      within(kept.closest("li") as HTMLElement).getByTestId("proposal-private-now"),
    ).toBeTruthy();
    expect(screen.queryByText(/Proposed new note: error handling spec/)).toBeNull();
  });

  it("says when a private note of theirs has the path, and what to do", async () => {
    await unlockForTest();
    const taken = store.notes.get("note-002")?.path ?? "";
    await transport.folders.settings.set(taken, "private", "file");
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    const later = new Date(Date.now() + 60_000).toISOString();
    store.proposals.set("prop-002", { ...p, path: taken, created_at: later });

    render(() => <ReviewingPanel />);

    const said = await screen.findByTestId("proposal-path-taken", undefined, { timeout: 5000 });
    expect(said).toHaveTextContent(/already have a note/);
    const card = within(said.closest("li") as HTMLElement);
    expect(card.getByRole("button", { name: "Open" })).toBeEnabled();
    expect(card.getByRole("button", { name: "Discard" })).toBeEnabled();
    expect(card.getByRole("button", { name: "Accept" })).toBeDisabled();

    // It goes with the clash.
    await transport.notes.updateMetadata("note-002", { path: "elsewhere/free" });
    refetchNotes();
    await waitFor(() => expect(screen.queryByTestId("proposal-path-taken")).toBeNull());
    expect(card.getByRole("button", { name: "Accept" })).toBeEnabled();
  });
});

describe("ReviewingPanel — keyboard + filters + bulk select", () => {
  // Each tool answers its key and a button on the page, which also names the
  // key, so a person who has not learnt the keys finds them.
  const press = (key: string) => () =>
    document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  const clickButton = (name: string) => () =>
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));
  it.each([
    { how: "keyboard", filter: press("/"), shortcuts: press("?") },
    { how: "button", filter: clickButton("Filter"), shortcuts: clickButton("Shortcuts") },
  ])("the filter bar and shortcuts panel open by $how", async ({ filter, shortcuts }) => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(screen.getByRole("button", { name: /^Filter/ })).toHaveAttribute("title", "Filter (/)");
    expect(screen.getByRole("link", { name: "History" })).toHaveAttribute(
      "href",
      "/reviewing/history",
    );

    expect(screen.queryByTestId("filter-bar")).not.toBeInTheDocument();
    filter();
    expect(screen.getByTestId("filter-bar")).toBeInTheDocument();
    filter();
    expect(screen.queryByTestId("filter-bar")).not.toBeInTheDocument();

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    shortcuts();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Keyboard shortcuts")).toBeInTheDocument();
    expect(screen.getByText(/to select several/)).toBeInTheDocument();
  });

  it("`?` from a physical keyboard opens the shortcuts panel and closes it again", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    const pressQuestionMark = () =>
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent("keydown", { key: "?", shiftKey: true, code: "Slash", bubbles: true }),
      );

    pressQuestionMark();
    const dialog = screen.getByRole("dialog");
    // The dialog takes focus once it mounts, which is where the next press lands.
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    pressQuestionMark();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps the queue when the landed-notes read fails", async () => {
    await unlockForTest();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(transport.notes, "list").mockRejectedValue(
      new ApiErrorResponse(502, { code: "server_error", message: "deploying" }),
    );
    render(() => (
      <RouteErrorBoundary>
        <ReviewingPanel />
      </RouteErrorBoundary>
    ));
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(screen.queryByText("This page stopped working.")).toBeNull();
  });

  it("`?` closes only its own panel, and holding it down does nothing more", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    const press = (target: EventTarget, repeat = false) =>
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "?",
          shiftKey: true,
          code: "Slash",
          bubbles: true,
          repeat,
        }),
      );
    press(document.body);
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    // The key that opened it, still held.
    press(document.activeElement as Element, true);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Typed into some other dialog on top: that dialog's character, not ours.
    const other = document.createElement("div");
    other.setAttribute("role", "dialog");
    other.setAttribute("aria-modal", "true");
    const field = document.createElement("input");
    other.appendChild(field);
    document.body.appendChild(other);
    press(field);
    other.remove();
    expect(dialog).toBeInTheDocument();
    expect(dialog.isConnected).toBe(true);
  });

  it("`?` closes the shortcuts panel after focus falls to the page body", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    const press = () =>
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent("keydown", { key: "?", shiftKey: true, code: "Slash", bubbles: true }),
      );
    press();
    const dialog = screen.getByRole("dialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    // Clicking the panel's plain text drops focus to body.
    (document.activeElement as HTMLElement).blur();
    expect(document.activeElement).toBe(document.body);

    // With another dialog open on top, body belongs to that one, not ours.
    const other = document.createElement("div");
    other.setAttribute("role", "dialog");
    other.setAttribute("aria-modal", "true");
    document.body.appendChild(other);
    press();
    other.remove();
    expect(dialog.isConnected).toBe(true);

    press();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("`j` moves focus down the list", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    const queue = screen.getByTestId("proposal-queue");
    const items = queue.querySelectorAll("li");
    // First item is focused by default.
    expect(items[0]).toHaveAttribute("data-focused", "true");
    fireEvent.keyDown(document, { key: "j" });
    expect(items[1]).toHaveAttribute("data-focused", "true");
    expect(items[0]).not.toHaveAttribute("data-focused");
  });

  it("`a` accepts the focused proposal", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    // Default focused index is 0 → latency-simulator card.
    fireEvent.keyDown(document, { key: "a" });
    await waitFor(() =>
      expect(screen.queryByText(/Proposed addition: latency simulator/)).not.toBeInTheDocument(),
    );
    expect(await screen.findByTestId("toast")).toHaveTextContent("Accepted.");
  });

  // Shift+click needs a Shift key: Select gives each card a checkbox, for a
  // phone or a keyboard. A shift+press that selects a card selects no text.
  // The bar says how to select more the way the person is selecting.
  it.each([
    {
      way: "shift+click",
      more: /Shift-click/,
      select: (inner: HTMLElement) => {
        expect(fireEvent.mouseDown(inner, { shiftKey: true })).toBe(false);
        fireEvent.click(inner, { shiftKey: true });
      },
    },
    {
      way: "Select, then its checkbox",
      more: /^Tick more cards/,
      select: (inner: HTMLElement) => {
        fireEvent.click(screen.getByRole("button", { name: "Select" }));
        fireEvent.click(within(inner).getByRole("checkbox", { name: /^Select / }));
      },
    },
  ])("$way selects a card and reveals the action bar", async ({ more, select }) => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed addition: latency simulator/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    const inner = within(card).getByTestId("proposal-card");
    expect(screen.queryByTestId("bulk-action-bar")).not.toBeInTheDocument();
    select(inner);
    expect(inner).toHaveAttribute("data-selected", "true");
    expect(within(screen.getByTestId("bulk-action-bar")).getByText(more)).toBeInTheDocument();
  });

  it("bulk discard takes the selected cards still listed, and toasts once", async () => {
    await unlockForTest();
    const dismissed = vi.spyOn(transport.proposals, "dismiss");
    render(() => <ReviewingPanel />);
    const first = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed addition: latency simulator/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    const second = screen
      .getByRole("heading", { name: /Proposed new note: error handling spec/ })
      .closest("li") as HTMLElement;
    fireEvent.click(within(first).getByTestId("proposal-card"), { shiftKey: true });
    fireEvent.click(within(second).getByTestId("proposal-card"), { shiftKey: true });

    const third = screen
      .getAllByTestId("proposal-card")
      .find((c) => !first.contains(c) && !second.contains(c)) as HTMLElement;
    fireEvent.click(third, { shiftKey: true });

    const bar = screen.getByTestId("bulk-action-bar");
    expect(bar).toHaveTextContent("3 selected");
    // The third one's proposal goes, as when its note is erased.
    store.proposals.delete("prop-003");
    await pendingProposals.refresh();
    await waitFor(() => expect(bar).toHaveTextContent("2 selected"));
    fireEvent.click(within(bar).getByRole("button", { name: /^Discard$/ }));

    await waitFor(() =>
      expect(screen.queryByText(/Proposed addition: latency simulator/)).not.toBeInTheDocument(),
    );
    expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument();
    expect(await screen.findByTestId("toast")).toHaveTextContent("Discarded 2.");
    expect(dismissed).toHaveBeenCalledTimes(2);
  });

  it("244: a bulk discard names a note one of them left", async () => {
    await unlockForTest();
    vi.spyOn(transport.proposals, "dismiss").mockImplementation(async (id) =>
      id === "prop-002" ? { noteId: "note-left", path: "inbox/left behind" } : null,
    );
    render(() => <ReviewingPanel />);
    const first = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed addition: latency simulator/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    const second = screen
      .getByRole("heading", { name: /Proposed new note: error handling spec/ })
      .closest("li") as HTMLElement;
    fireEvent.click(within(first).getByTestId("proposal-card"), { shiftKey: true });
    fireEvent.click(within(second).getByTestId("proposal-card"), { shiftKey: true });

    fireEvent.click(
      within(screen.getByTestId("bulk-action-bar")).getByRole("button", { name: /^Discard$/ }),
    );

    await waitFor(() =>
      expect(screen.getByTestId("toast-stack")).toHaveTextContent(
        /still in your notes, at inbox\/left behind/,
      ),
    );
  });

  it("Escape clears bulk selection when the panels are closed", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed addition: latency simulator/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByTestId("proposal-card"), { shiftKey: true });
    expect(screen.getByTestId("bulk-action-bar")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("bulk-action-bar")).not.toBeInTheDocument();
  });

  it("`j` moves real DOM focus to the matching <li>", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    const queue = screen.getByTestId("proposal-queue");
    const items = queue.querySelectorAll("li");
    // Every item is virtually focusable.
    for (const li of Array.from(items)) {
      expect(li).toHaveAttribute("tabindex", "-1");
    }
    // Drive focus via j; the DOM's activeElement should match the
    // newly-focused li.
    fireEvent.keyDown(document, { key: "j" });
    expect(document.activeElement).toBe(items[1]);
  });

  // A discard is named by its note, never by an id, and Undo is offered only
  // where the server will take it: not for one sealed under a shared key a
  // disconnect or Re-secure has moved on from, which its card says first. A
  // move while the Undo shows, in this tab or another, takes it away at once.
  // In a bulk discard after a move, one on the old key does not take the Undo
  // from one on the new key.
  it.each([
    { via: "single", olderKey: true, undoFails: false, keyMoves: null },
    { via: "bulk", olderKey: true, undoFails: false, keyMoves: null },
    { via: "bulk", olderKey: false, undoFails: true, keyMoves: null },
    { via: "single", olderKey: false, undoFails: false, keyMoves: "this tab" },
    { via: "single", olderKey: false, undoFails: false, keyMoves: "another tab" },
    { via: "bulk", olderKey: false, undoFails: false, keyMoves: "another tab" },
    { via: "bulk", olderKey: false, undoFails: false, keyMoves: "before, with one on the new key" },
  ])("a discard says plainly what Undo can do ($via, older key: $olderKey, undo fails: $undoFails, key moves in: $keyMoves)", async ({
    via,
    olderKey,
    undoFails,
    keyMoves,
  }) => {
    sessionStore.signIn(null, SEED_ACCOUNT_ID);
    await unlockForTest();
    const p = store.proposals.get("prop-001");
    if (!p) throw new Error("seed proposal prop-001 is missing");
    store.proposals.set("prop-001", {
      ...p,
      path: "decisions/mock-layer",
      ...(olderKey || keyMoves ? { seal_key: store.sharedKeyVersion } : {}),
    });
    if (olderKey) store.sharedKeyVersion += 1;
    const mixed = keyMoves === "before, with one on the new key";
    if (mixed) {
      moveSharedKey();
      const q = store.proposals.get("prop-002");
      if (!q) throw new Error("seed proposal prop-002 is missing");
      store.proposals.set("prop-002", { ...q, seal_key: store.sharedKeyVersion });
    }
    if (undoFails) {
      vi.spyOn(transport.proposals, "undo").mockRejectedValue(
        new ApiErrorResponse(500, { code: "server_error", message: "Synthetic undo failure" }),
      );
    }

    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    // Said on the card before the press, not only after it.
    expect(within(card).queryByTestId("proposal-no-undo") !== null).toBe(olderKey || mixed);
    if (via === "bulk") {
      fireEvent.click(within(card).getByTestId("proposal-card"), { shiftKey: true });
      if (mixed) {
        const other = screen
          .getByText(/Proposed new note: error handling spec/)
          .closest("li") as HTMLElement;
        fireEvent.click(within(other).getByTestId("proposal-card"), { shiftKey: true });
      }
      fireEvent.click(
        within(screen.getByTestId("bulk-action-bar")).getByRole("button", { name: /^Discard$/ }),
      );
    } else fireEvent.click(within(card).getByRole("button", { name: /^Discard$/ }));
    await waitFor(() =>
      expect(screen.queryByText(/Proposed addition: latency simulator/)).not.toBeInTheDocument(),
    );

    const toast = await screen.findByTestId("toast");
    if (mixed) {
      expect(toast).toHaveTextContent(/can't be undone/);
      expect(within(toast).getByRole("button", { name: "Undo" })).toBeInTheDocument();
    } else if (keyMoves) {
      expect(within(toast).getByRole("button", { name: "Undo" })).toBeInTheDocument();
      if (keyMoves === "this tab") moveSharedKey();
      else {
        const otherTab = createTabChannel();
        onTestFinished(() => otherTab.close());
        otherTab.tell({
          kind: "key-moved",
          accountId: SEED_ACCOUNT_ID,
          version: store.sharedKeyVersion + 1,
        });
      }
      await waitFor(() => expect(within(toast).queryByRole("button", { name: "Undo" })).toBeNull());
      expect(toast).toHaveTextContent(/can't be undone/);
    } else if (olderKey) {
      expect(toast).toHaveTextContent(/can't be undone/);
      expect(within(toast).queryByRole("button", { name: "Undo" })).toBeNull();
    } else {
      fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
      await waitFor(
        () =>
          expect(screen.getByTestId("toast-stack")).toHaveTextContent(
            /Couldn't restore "decisions\/mock-layer"/,
          ),
        { timeout: 5000 },
      );
    }
    expect(document.body.textContent).not.toContain("prop-001");
  });

  it("focusedIndex clamps visually when items shrink", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    // Move focus to the last visible card (index 2).
    fireEvent.keyDown(document, { key: "j" });
    fireEvent.keyDown(document, { key: "j" });
    const items = screen.getByTestId("proposal-queue").querySelectorAll("li");
    expect(items[2]).toHaveAttribute("data-focused", "true");

    // Filter to "new" badges only — the focused-card (the conflict
    // edit-proposal at index 2) drops out of view. The clamp should
    // re-aim the ring at the last remaining item.
    fireEvent.keyDown(document, { key: "/" });
    fireEvent.click(screen.getByRole("button", { name: "new note" }));
    fireEvent.keyDown(document, { key: "/" });
    const filteredItems = screen.getByTestId("proposal-queue").querySelectorAll("li");
    // At least one li should still be focused — never zero.
    const focusedCount = Array.from(filteredItems).filter(
      (li) => li.getAttribute("data-focused") === "true",
    ).length;
    expect(focusedCount).toBe(1);
  });

  // Note: "shortcuts are inert while focus is in an input" is covered at the
  // registry level (tests/unit/lib/keyboard/registry.test.tsx). The former
  // integration test here relied on the inline edit-first panel's text input,
  // which was removed when Edit first moved to the editor route.
});

describe("ReviewingPanel — open navigation", () => {
  it("Open invokes onEditProposal (and skips the inline panel)", async () => {
    await unlockForTest();
    const onEditProposal = vi.fn();
    render(() => <ReviewingPanel onEditProposal={onEditProposal} />);

    const card = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed new note: error handling spec/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^Open$/ }));

    expect(onEditProposal).toHaveBeenCalledOnce();
    expect(onEditProposal.mock.calls[0]?.[0]).toMatch(/^prop-/);
    // Navigation path is taken, so the inline panel must not mount.
    expect(within(card).queryByTestId("edit-first-panel")).not.toBeInTheDocument();
  });

  it("offers one Open action per card, with no separate View", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel onEditProposal={vi.fn()} />);
    const card = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed addition: latency simulator/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    expect(within(card).getByRole("button", { name: /^Open$/ })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /^View$/ })).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: /^Edit first$/ })).not.toBeInTheDocument();
  });
});

describe("ReviewingPanel — conflict dialog", () => {
  it("74: an accept refused because the note's sharing changed says so, with no conflict dialog", async () => {
    await unlockForTest();
    const message =
      "This note's sharing changed in another tab or device. Open it again, then accept.";
    vi.spyOn(transport.proposals, "accept").mockRejectedValue(
      new ApiErrorResponse(409, { code: "invalid_input", message }, true),
    );
    render(() => <ReviewingPanel />);
    const accept = await screen.findAllByRole("button", { name: /^Accept$/ }, { timeout: 5000 });
    fireEvent.click(accept[0] as HTMLElement);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText("Target note changed")).toBeNull();
  });

  it("accepting a conflict-flagged proposal opens the ConflictDialog", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const conflictCard = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed paragraph rewrite \(will conflict on accept\)/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(conflictCard).getByRole("button", { name: /^Accept$/ }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Target note changed")).toBeInTheDocument();

    // Card was optimistically hidden during the failed accept; the
    // conflict dialog absorbs the failure (no toast), and we expect the
    // card to be restored to the queue once the conflict path runs.
    expect(screen.getByRole("heading", { name: /Proposed paragraph rewrite/ })).toBeInTheDocument();
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });

  it("ConflictDialog → Edit first closes the dialog and opens the editor route", async () => {
    await unlockForTest();
    const onEditProposal = vi.fn();
    render(() => <ReviewingPanel onEditProposal={onEditProposal} />);

    const conflictCard = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed paragraph rewrite \(will conflict on accept\)/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(conflictCard).getByRole("button", { name: /^Accept$/ }));

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Edit first$/ }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(onEditProposal).toHaveBeenCalledOnce();
    // Straight to this proposal's review, which merges it onto the note as it is now.
    expect(onEditProposal.mock.calls[0]?.[0]).toBe("prop-003");
  });

  it("ConflictDialog → Cancel leaves the card pending in the queue without acting", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const conflictCard = await waitFor(
      () =>
        screen
          .getByRole("heading", { name: /Proposed paragraph rewrite \(will conflict on accept\)/ })
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(conflictCard).getByRole("button", { name: /^Accept$/ }));

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Cancel$/ }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // Card is still in the queue, no toast surfaced.
    expect(
      screen.getByRole("heading", {
        name: /Proposed paragraph rewrite \(will conflict on accept\)/,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });

  it("ConflictDialog → Discard hides the card and shows the Discarded toast", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", {
            name: /Proposed paragraph rewrite \(will conflict on accept\)/,
          }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    fireEvent.click(
      within(
        screen
          .getByRole("heading", { name: /Proposed paragraph rewrite \(will conflict on accept\)/ })
          .closest("li") as HTMLElement,
      ).getByRole("button", { name: /^Accept$/ }),
    );

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Discard$/ }));

    await waitFor(() =>
      expect(
        screen.queryByText(/Proposed paragraph rewrite \(will conflict on accept\)/),
      ).not.toBeInTheDocument(),
    );
    expect(await screen.findByTestId("toast")).toHaveTextContent("Discarded.");
  });
});

describe("ReviewingPanel — live updates", () => {
  it("refetches and surfaces a new card when proposal.created lands", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });

    // An agent proposal arriving: insert the row into the store and
    // publish the domain event over the bus. The panel refetches, and the
    // new card renders from the store's body.
    store.proposals.set("prop-live", {
      proposal_id: "prop-live",
      target_note_id: null,
      pairing_id: "pair-001",
      body: "Live proposal: just landed",
      status: "pending",
      created_at: nowIso(),
      resolved_at: null,
      resolution_reason_ciphertext: null,
      auto_accepted: false,
    });
    publish({
      type: "proposal.created",
      proposal: {
        proposal_id: "prop-live",
        target_note_id: null,
        pairing_id: "pair-001",
        body_ciphertext: "fake-sealed",
        nonce: "",
        associated_data: "",
        status: "pending",
        created_at: nowIso(),
        resolved_at: null,
        resolution_reason_ciphertext: null,
        auto_accepted: false,
      },
    });

    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(4), {
      timeout: 5000,
    });
    expect(screen.getByText("Live proposal: just landed")).toBeInTheDocument();
  });

  it("refetches and drops the card when proposal.resolved fires for an unhidden id", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed new note: error handling spec/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );

    // Resolve prop-002 engine-side (mimicking another client acting) and
    // publish the bus event. The panel should refetch and the card
    // should disappear without going through the local optimistic flow.
    resolveInStore("prop-002", "dismissed");
    publish({
      type: "proposal.resolved",
      proposal: {
        proposal_id: "prop-002",
        target_note_id: null,
        pairing_id: "pair-001",
        body_ciphertext: "fake-sealed",
        nonce: "",
        associated_data: "",
        status: "dismissed",
        created_at: nowIso(),
        resolved_at: nowIso(),
        resolution_reason_ciphertext: null,
        auto_accepted: false,
      },
    });

    await waitFor(() =>
      expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument(),
    );
  });

  it("history view does not subscribe to the bus", async () => {
    await unlockForTest();
    resolveInStore("prop-001", "accepted");
    render(() => <ReviewingPanel view="history" />);
    await waitFor(
      () =>
        expect(
          screen.getByRole("heading", { name: /Proposed addition: latency simulator/ }),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );

    // Publish an event the pending view would refetch on. The history view
    // ignores it; no refetch fires, and the existing card stays put.
    publish({
      type: "proposal.created",
      proposal: {
        proposal_id: "prop-ghost",
        target_note_id: null,
        pairing_id: "pair-001",
        body_ciphertext: "fake-sealed",
        nonce: "",
        associated_data: "",
        status: "pending",
        created_at: nowIso(),
        resolved_at: null,
        resolution_reason_ciphertext: null,
        auto_accepted: false,
      },
    });
    // Microtask flush so any (mistaken) subscription would have time to
    // dispatch its handler. The history view doesn't subscribe so no
    // refetch will fire; the card count must stay at 1. Looping a few
    // microtasks is more reliable than a fixed-duration timer.
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.getAllByTestId("proposal-card")).toHaveLength(1);
  });
});

describe("ReviewingPanel - a move an agent proposes", () => {
  /** The queue holds one move of a trusted note to a shared folder, or History
   *  one accepted; `refusedAt` cannot be moved to. `known`: this browser has the note. */
  async function show(view: "pending" | "history", refusedAt = "", known = true) {
    const seeded = (await transport.proposals.list("pending"))[0] as Proposal;
    const settled = view === "history";
    const move: Proposal = {
      ...seeded,
      proposal_id: "prop-move",
      target_note_id: "note-002",
      ...(known ? { path: "inbox/plan" } : { path: undefined }),
      auto_accepted: false,
      status: settled ? "accepted" : "pending",
      resolved_at: settled ? nowIso() : null,
      move: {},
      moving: { ...(known ? { from: "inbox/plan", name: "plan" } : {}), to: "work/plan" },
    };
    vi.spyOn(transport.proposals, "list").mockResolvedValue([move]);
    vi.spyOn(transport.proposals, "readBody").mockResolvedValue({ body: "Tidying up" });
    vi.spyOn(transport.proposals, "reviewMove").mockImplementation(async (_p, to = "") => ({
      from: "inbox/plan",
      to,
      refused: to === refusedAt ? "Agents can't use that folder." : null,
      effect: to === "diary/plan" ? "now-private" : null,
      before: "trusted",
      after: to === "diary/plan" ? "private" : "shared",
      links: 2,
      linksComplete: true,
      namedToAgents: to === "diary/plan",
    }));
    const accept = vi
      .spyOn(transport.proposals, "accept")
      .mockImplementation(async (_item, opts) => {
        if (opts?.path) opts.onLinksLeft?.();
        return "note-002";
      });
    // As the app does: a card that suspends takes the page away and puts it back.
    render(() => (
      <Suspense>
        <ReviewingPanel view={view} onEditProposal={() => {}} />
      </Suspense>
    ));
    const card = await screen.findByTestId("proposal-card");
    return { card: within(card), accept };
  }

  it("shows both paths, the links and the access it changes, and accepts it there", async () => {
    await unlockForTest();
    const { card, accept } = await show("pending");
    expect(card.getByTestId("move-from")).toHaveTextContent("inbox/plan");
    expect(card.getByTestId("move-to")).toHaveTextContent("work/plan");
    await waitFor(() => expect(card.getByRole("status")).toHaveTextContent(/2 links/));
    expect(card.getByRole("status")).toHaveTextContent(/from Trusted to Shared/);
    // There is no text to open or compare.
    expect(card.queryByRole("button", { name: /Open/ })).toBeNull();
    fireEvent.click(card.getByRole("button", { name: /Accept/ }));
    await waitFor(() => expect(accept).toHaveBeenCalled());
    expect(accept.mock.calls[0]?.[1]?.path).toBeUndefined();
  });

  it("names no note this browser does not know, in the bridge's words or its own, and offers no Accept", async () => {
    await unlockForTest();
    const { card } = await show("pending", "", false);
    await waitFor(() => expect(card.getByRole("status")).toHaveTextContent(/2 links/));
    expect(card.getByRole("heading")).not.toHaveTextContent(/plan|Tidying/);
    expect(card.getByTestId("move-from")).toHaveTextContent("Not known");
    expect(card.getByRole("button", { name: /Accept/ })).toBeDisabled();
  });

  it("holds Accept, by button and by key, until a refused move is sent somewhere else", async () => {
    await unlockForTest();
    const { card, accept } = await show("pending", "work/plan");
    expect(await card.findByText(/Agents can't use that folder/)).toBeInTheDocument();
    expect(card.getByRole("button", { name: /Accept/ })).toBeDisabled();
    fireEvent.keyDown(document, { key: "a" });
    expect(accept).not.toHaveBeenCalled();
    // The field takes the note's name too, and says what comes of what is typed.
    fireEvent.input(card.getByRole("textbox", { name: /new folder and name/i }), {
      target: { value: "diary/plan" },
    });
    await waitFor(() =>
      expect(card.getByRole("status")).toHaveTextContent(/named plan, in the folder diary/),
    );
    // Not made yet, so nothing is said as done.
    expect(card.getByRole("status")).toHaveTextContent(/will become private/);
    expect(card.getByRole("status")).not.toHaveTextContent(/is now|stayed/);
    expect(card.getByRole("status")).toHaveTextContent(/agents will see its new name/);
    await waitFor(() => expect(card.getByRole("button", { name: /Accept/ })).toBeEnabled());
    fireEvent.keyDown(document, { key: "a" });
    await waitFor(() => expect(accept).toHaveBeenCalled());
    expect(accept.mock.calls[0]?.[1]).toMatchObject({ path: "diary/plan" });
    expect(await screen.findByText(/links in other notes were left/)).toBeInTheDocument();
  });

  it("keeps the field being typed in when the queue is read again, whatever else comes or goes", async () => {
    await unlockForTest();
    const { card, accept } = await show("pending");
    const list = vi.mocked(transport.proposals.list);
    const [move] = (await list("pending")) as [Proposal];
    const other = { ...move, move: undefined, moving: undefined, target_note_id: null };
    const queue = async (...rows: Proposal[]) => {
      list.mockResolvedValue(rows);
      publish({ type: "proposal.created", proposal: move });
      await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(rows.length));
    };
    // `j` has moved the focus ring to the last card.
    await queue({ ...move }, { ...other, proposal_id: "prop-old", created_at: "2020-01-01" });
    fireEvent.keyDown(document, { key: "j" });
    const field = card.getByRole("textbox") as HTMLInputElement;
    field.focus();
    fireEvent.input(field, { target: { value: "dia" } });
    field.setSelectionRange(1, 1);
    await queue(
      { ...other, proposal_id: "prop-new", created_at: "2099-01-01" } as Proposal,
      { ...move, proposal_id: "prop-move-2" },
      { ...move },
      { ...other, proposal_id: "prop-old", created_at: "2020-01-01" } as Proposal,
    );
    // A newer one above does not move the ring, or the keys would act on another.
    expect(document.querySelector("[data-focused]")).toHaveAttribute("data-item", "prop-old");
    await queue({ ...move });
    expect(screen.getByRole("textbox")).toBe(field);
    expect(document.activeElement).toBe(field);
    expect([field.value, field.selectionStart]).toEqual(["dia", 1]);
    expect(accept).not.toHaveBeenCalled();
  });

  // Only the notice shown just after an accept can undo it, as for an edit.
  it("lists an accepted one in History, with nothing to change and no Undo", async () => {
    await unlockForTest();
    const { card } = await show("history");
    expect(card.getByTestId("move-to")).toHaveTextContent("work/plan");
    expect(card.queryByRole("textbox")).toBeNull();
    expect(card.queryByRole("button", { name: /Undo/ })).toBeNull();
  });
});
