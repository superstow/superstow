/**
 * Integration test: render ReviewingPanel against the seeded fake engine,
 * exercise pending + history views, the body-read path, empty state, the
 * no-key unauthorised redirect, and the accept/undo action loop.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { ApiErrorResponse } from "@/lib/api/errors";
import { _resetShortcutRegistryForTests } from "@/lib/keyboard/registry";
import { _resetMockBusForTests, publish } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install, nowIso, store } from "../../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../../support/unlock";

// These panels carry desktop-only actions (revealing a file on disk, pulling
// from the relay) that the web build folds away. The suite drives them over
// the IPC fake engine, so it renders the desktop variant.
vi.mock("@/lib/platform", () => ({ IS_DESKTOP: true }));

/**
 * Arrange history out of band: flip a seeded proposal to a resolved state by
 * poking the store (status + resolved_at), the way a desktop integration test
 * would poke the vault. We are simulating history, not testing the accept flow.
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
  _resetShortcutRegistryForTests();
  _resetMockBusForTests();
  install();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetShortcutRegistryForTests();
  _resetMockBusForTests();
  vi.restoreAllMocks();
});

describe("ReviewingPanel — pending", () => {
  it("decrypts and lists the seeded pending proposals", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(screen.getByText(/Proposed new note: error handling spec/)).toBeInTheDocument();
    const cards = screen.getAllByTestId("proposal-card");
    expect(cards.length).toBe(3);
  });

  it("renders the empty state when no proposals are pending", async () => {
    await unlockForTest();
    // Pre-resolve all seeded proposals in the engine store so the list comes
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

  it("calls onUnauthorized when no content key is loaded", () => {
    const onUnauthorized = vi.fn();
    render(() => <ReviewingPanel onUnauthorized={onUnauthorized} />);
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });
});

describe("ReviewingPanel — history", () => {
  it("lists resolved proposals and not pending ones", async () => {
    await unlockForTest();
    resolveInStore("prop-001", "accepted");
    render(() => <ReviewingPanel view="history" />);
    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
      { timeout: 5000 },
    );
    // prop-002 is still pending so it should not appear in history
    expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument();
  });

  it("renders the history empty state when nothing is resolved", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel view="history" />);
    await waitFor(() => expect(screen.getByTestId("empty-queue")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.getByText(/Nothing resolved yet/)).toBeInTheDocument();
  });

  it("renders no hints inline on any card", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });
    // desktop wire: no hints on proposals — the desktop ProposalWire
    // deliberately omits `hints` (it means "not yet computed"), so no card
    // can carry the seeded overlap hint this test used to assert on.
    expect(screen.queryByTestId("proposal-hints")).not.toBeInTheDocument();
    expect(screen.queryByTestId("proposal-hint")).not.toBeInTheDocument();
  });

  it("does not render Accept/Discard buttons on history cards", async () => {
    await unlockForTest();
    resolveInStore("prop-001", "accepted");
    render(() => <ReviewingPanel view="history" />);
    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(screen.queryByRole("button", { name: /Accept/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Discard/ })).not.toBeInTheDocument();
  });
});

describe("ReviewingPanel — action loop", () => {
  it("accept hides the card and surfaces an undo toast", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const latencyCard = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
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

  it("clicking Undo on the toast restores the card to the queue", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const latencyCard = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(latencyCard).getByRole("button", { name: /^Accept$/ }));

    const undoBtn = await within(await screen.findByTestId("toast")).findByRole("button", {
      name: "Undo",
    });
    fireEvent.click(undoBtn);

    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
      { timeout: 5000 },
    );
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });

  it("discard hides the card and shows the Discarded toast", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const card = await waitFor(
      () => screen.getByText(/Proposed new note: error handling spec/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^Discard$/ }));

    await waitFor(() =>
      expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument(),
    );
    expect(await screen.findByTestId("toast")).toHaveTextContent("Discarded.");
  });

  // Auto-dismiss behaviour lives in the Toast primitive's own test
  // suite — see tests/unit/components/primitives/Toast.test.tsx.
  // Mixing fake timers with the panel's real-async resource (Argon2id
  // derivation + mock fetch) is fragile; the toast primitive is the
  // honest place for the timing assertion.
});

describe("ReviewingPanel — keyboard + filters + bulk select", () => {
  it("`/` toggles the filter bar; `?` toggles the shortcuts panel", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
      { timeout: 5000 },
    );

    expect(screen.queryByTestId("filter-bar")).not.toBeInTheDocument();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    expect(screen.getByTestId("filter-bar")).toBeInTheDocument();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    expect(screen.queryByTestId("filter-bar")).not.toBeInTheDocument();

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Keyboard shortcuts")).toBeInTheDocument();
  });

  it("`j` moves focus down the list", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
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
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
      { timeout: 5000 },
    );
    // Default focused index is 0 → latency-simulator card.
    fireEvent.keyDown(document, { key: "a" });
    await waitFor(() =>
      expect(screen.queryByText(/Proposed addition: latency simulator/)).not.toBeInTheDocument(),
    );
    expect(await screen.findByTestId("toast")).toHaveTextContent("Accepted.");
  });

  it("shift+click on a card toggles bulk selection + reveals the action bar", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    const inner = within(card).getByTestId("proposal-card");
    expect(screen.queryByTestId("bulk-action-bar")).not.toBeInTheDocument();
    fireEvent.click(inner, { shiftKey: true });
    expect(inner).toHaveAttribute("data-selected", "true");
    expect(screen.getByTestId("bulk-action-bar")).toBeInTheDocument();
  });

  it("bulk discard from the action bar hides all selected cards and toasts once", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const first = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    const second = screen
      .getByText(/Proposed new note: error handling spec/)
      .closest("li") as HTMLElement;
    fireEvent.click(within(first).getByTestId("proposal-card"), { shiftKey: true });
    fireEvent.click(within(second).getByTestId("proposal-card"), { shiftKey: true });

    const bar = screen.getByTestId("bulk-action-bar");
    expect(bar).toHaveTextContent("2 selected");
    fireEvent.click(within(bar).getByRole("button", { name: /^Discard$/ }));

    await waitFor(() =>
      expect(screen.queryByText(/Proposed addition: latency simulator/)).not.toBeInTheDocument(),
    );
    expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument();
    expect(await screen.findByTestId("toast")).toHaveTextContent("Discarded 2.");
  });

  it("Escape clears bulk selection when the panels are closed", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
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
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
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

  it("bulkUndo surfaces a danger toast when the underlying undo fails", async () => {
    await unlockForTest();

    // Force every undo to fail at the transport seam. The dismiss itself
    // genuinely landed in the engine, so the card won't reappear — the
    // danger toast is the only honest signal the user has.
    vi.spyOn(transport.proposals, "undo").mockRejectedValue(
      new ApiErrorResponse(500, { code: "server_error", message: "Synthetic undo failure" }),
    );

    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByTestId("proposal-card"), { shiftKey: true });
    fireEvent.click(
      within(screen.getByTestId("bulk-action-bar")).getByRole("button", { name: /^Discard$/ }),
    );
    await waitFor(() =>
      expect(screen.queryByText(/Proposed addition: latency simulator/)).not.toBeInTheDocument(),
    );
    const toast = await screen.findByTestId("toast");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));

    // Danger toast names the failure so the user isn't left guessing.
    await waitFor(
      () => {
        const dangerToast = screen
          .queryAllByTestId("toast")
          .find((t) => t.textContent?.includes("Couldn't restore"));
        expect(dangerToast).toBeDefined();
      },
      { timeout: 5000 },
    );
    // The proposal stays gone from the pending queue (it's discarded
    // server-side; the undo didn't take effect).
    expect(screen.queryByText(/Proposed addition: latency simulator/)).not.toBeInTheDocument();
  });

  it("focusedIndex clamps visually when items shrink", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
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

describe("ReviewingPanel — edit-first navigation", () => {
  it("invokes onEditProposal (and skips the inline panel) when a handler is supplied", async () => {
    await unlockForTest();
    const onEditProposal = vi.fn();
    render(() => <ReviewingPanel onEditProposal={onEditProposal} />);

    const card = await waitFor(
      () => screen.getByText(/Proposed new note: error handling spec/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^Edit first$/ }));

    expect(onEditProposal).toHaveBeenCalledOnce();
    expect(onEditProposal.mock.calls[0]?.[0]).toMatch(/^prop-/);
    // Navigation path is taken, so the inline panel must not mount.
    expect(within(card).queryByTestId("edit-first-panel")).not.toBeInTheDocument();
  });
});

describe("ReviewingPanel — quick view", () => {
  it("View opens the read-only peek; Back to queue closes it", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^View$/ }));

    expect(await screen.findByTestId("quick-view-body")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Back to queue/ }));
    await waitFor(() => expect(screen.queryByTestId("quick-view-body")).not.toBeInTheDocument());
  });

  it("Accept from the peek closes it and shows the Accepted toast", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^View$/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Accept$/ }));

    await waitFor(() => expect(screen.queryByTestId("quick-view-body")).not.toBeInTheDocument());
    expect(await screen.findByTestId("toast")).toHaveTextContent("Accepted.");
  });

  it("Escape closes the peek", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^View$/ }));
    expect(await screen.findByTestId("quick-view-body")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("quick-view-body")).not.toBeInTheDocument());
  });

  it("prev/next walks the queue from within the peek", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^View$/ }));
    const dialog = await screen.findByRole("dialog");
    // First proposal: Previous disabled, Next enabled. (Position text is split
    // across nodes, so assert on textContent.)
    expect(within(dialog).getByRole("button", { name: /Previous proposal/ })).toBeDisabled();
    expect(dialog.textContent).toContain("1 of 3");
    fireEvent.click(within(dialog).getByRole("button", { name: /Next proposal/ }));
    // Next remounts the peek (keyed) onto the neighbour — re-query and confirm.
    await waitFor(() => expect(screen.getByRole("dialog").textContent).toContain("2 of 3"));
  });

  it("Discard from the peek closes it and shows the Discarded toast", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^View$/ }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Discard$/ }));

    await waitFor(() => expect(screen.queryByTestId("quick-view-body")).not.toBeInTheDocument());
    expect(await screen.findByTestId("toast")).toHaveTextContent("Discarded.");
  });
});

describe("ReviewingPanel — side by side", () => {
  // desktop wire: no hints on proposals. The desktop ProposalWire
  // (apps/desktop/src/commands/proposals.rs) has no `hints` field — the
  // overlap hint is the only entry point to the side-by-side comparison,
  // so the keep-both / supersede / merge resolution flows the old suite
  // drove through it are unreachable end-to-end on this wire. Those five
  // tests were removed rather than weakened; what remains asserts the
  // desktop reality — the affordance never renders.
  it("exposes no overlap hint or side-by-side affordance on any card", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });
    expect(screen.queryByTestId("proposal-hint")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Overlaps existing notes/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open side by side/ })).not.toBeInTheDocument();
  });
});

describe("ReviewingPanel — conflict dialog", () => {
  it("accepting a conflict-flagged proposal opens the ConflictDialog (without paragraph detail)", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const conflictCard = await waitFor(
      () =>
        screen
          .getByText(/Proposed paragraph rewrite \(will conflict on accept\)/)
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(conflictCard).getByRole("button", { name: /^Accept$/ }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Target note changed")).toBeInTheDocument();
    // desktop wire: an accept conflict carries no paragraph list — the
    // engine's conflict details ({ base, ... }) fail the frontend's stricter
    // ConflictDetails guard, so the dialog renders its detail-less fallback.
    // The old `conflict-changed-paragraphs` assertion was built on the
    // retired HTTP mock's shaped payload.
    expect(within(dialog).queryByTestId("conflict-changed-paragraphs")).not.toBeInTheDocument();

    // Card was optimistically hidden during the failed accept; the
    // conflict dialog absorbs the failure (no toast), and we expect the
    // card to be restored to the queue once the conflict path runs.
    expect(screen.getByText(/Proposed paragraph rewrite/)).toBeInTheDocument();
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });

  it("ConflictDialog → Edit first closes the dialog and opens the editor route", async () => {
    await unlockForTest();
    const onEditProposal = vi.fn();
    render(() => <ReviewingPanel onEditProposal={onEditProposal} />);

    const conflictCard = await waitFor(
      () =>
        screen
          .getByText(/Proposed paragraph rewrite \(will conflict on accept\)/)
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(conflictCard).getByRole("button", { name: /^Accept$/ }));

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Edit first$/ }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(onEditProposal).toHaveBeenCalledOnce();
    expect(onEditProposal.mock.calls[0]?.[0]).toMatch(/^prop-/);
  });

  it("ConflictDialog → Cancel leaves the card pending in the queue without acting", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    const conflictCard = await waitFor(
      () =>
        screen
          .getByText(/Proposed paragraph rewrite \(will conflict on accept\)/)
          .closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(conflictCard).getByRole("button", { name: /^Accept$/ }));

    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^Cancel$/ }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // Card is still in the queue, no toast surfaced.
    expect(
      screen.getByText(/Proposed paragraph rewrite \(will conflict on accept\)/),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });

  it("ConflictDialog → Discard hides the card and shows the Discarded toast", async () => {
    await unlockForTest();
    render(() => <ReviewingPanel />);

    await waitFor(
      () =>
        expect(
          screen.getByText(/Proposed paragraph rewrite \(will conflict on accept\)/),
        ).toBeInTheDocument(),
      { timeout: 5000 },
    );
    fireEvent.click(
      within(
        screen
          .getByText(/Proposed paragraph rewrite \(will conflict on accept\)/)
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

    // An agent proposal arriving: insert the row into the engine store and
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
      () => expect(screen.getByText(/Proposed new note: error handling spec/)).toBeInTheDocument(),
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
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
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

describe("Pull notes", () => {
  /*
   * The desktop is not pushed to: it polls the relay every fifteen minutes, so
   * a proposal an agent wrote a moment ago can sit on the relay until the next
   * tick. That is exactly when the reviewer is watching for it. This button
   * forces the pull the timer would have done later.
   */

  function withRelay() {
    store.relay = {
      url: "https://relay.test",
      pairing_id: "pair-relay",
      bearer: "b",
      provisioned_at: "2026-09-01T00:00:00Z",
      last_push_at: null,
      last_pull_at: null,
    };
  }

  it("pulls on demand and refreshes the queue", async () => {
    await unlockForTest();
    withRelay();
    const spy = vi.spyOn(transport.relay, "pull");
    render(() => <ReviewingPanel />);
    await waitFor(() => expect(screen.getByTestId("proposal-queue")).toBeInTheDocument(), {
      timeout: 5000,
    });

    fireEvent.click(screen.getByTestId("pull-notes"));
    await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText(/Nothing new on the relay/i)).toBeInTheDocument());
  });

  it("says so plainly when no relay is set up, rather than looking broken", async () => {
    await unlockForTest();
    store.relay = null;
    render(() => <ReviewingPanel />);
    await waitFor(() => expect(screen.getByTestId("proposal-queue")).toBeInTheDocument(), {
      timeout: 5000,
    });

    fireEvent.click(screen.getByTestId("pull-notes"));
    // A local-only vault has no relay. That is the ordinary case, not a fault.
    await waitFor(() =>
      expect(screen.getByText(/No relay is set up for this vault/i)).toBeInTheDocument(),
    );
  });

  it("is not offered in History, which is not a live queue", async () => {
    await unlockForTest();
    withRelay();
    render(() => <ReviewingPanel view="history" />);
    await waitFor(() => expect(screen.getByText(/Reviewing/i)).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.queryByTestId("pull-notes")).not.toBeInTheDocument();
  });
});
