/**
 * Integration test: render ReviewingPanel against the seeded mock,
 * exercise pending + history views, decryption path, empty state, the
 * no-key unauthorised redirect, and the accept/undo action loop.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { install } from "@/lib/api/mock/install";
import { SEED_KDF_PARAMS, SEED_PASSPHRASE } from "@/lib/api/mock/seed";
import { _resetMockBusForTests, publish } from "@/lib/api/mock/ws";
import { clearContentKey, deriveContentKey, setContentKey } from "@/lib/crypto";
import { _resetShortcutRegistryForTests } from "@/lib/keyboard/registry";
import { clearBearer } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  clearContentKey();
  _resetShortcutRegistryForTests();
  _resetMockBusForTests();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
  clearContentKey();
  _resetShortcutRegistryForTests();
  _resetMockBusForTests();
});

describe("ReviewingPanel — pending", () => {
  it("decrypts and lists the seeded pending proposals", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    // Pre-resolve all seeded proposals via the mock API so the list comes
    // back empty for the pending view. prop-003 has the force-conflict
    // flag, so dismiss it (which bypasses the accept-side flag) instead.
    const { api } = await import("@/lib/api/client");
    await api.proposals.accept("prop-001", {});
    await api.proposals.dismiss("prop-002");
    await api.proposals.dismiss("prop-003");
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    const { api } = await import("@/lib/api/client");
    await api.proposals.accept("prop-001", {});
    render(() => <ReviewingPanel view="history" />);
    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
      { timeout: 5000 },
    );
    // prop-002 is still pending so it should not appear in history
    expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument();
  });

  it("renders the history empty state when nothing is resolved", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <ReviewingPanel view="history" />);
    await waitFor(() => expect(screen.getByTestId("empty-queue")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.getByText(/Nothing resolved yet/)).toBeInTheDocument();
  });

  it("renders seeded hints inline on the card that carries them", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <ReviewingPanel />);
    const overlapCard = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    const hint = within(overlapCard).getByTestId("proposal-hint");
    expect(hint).toHaveAttribute("data-kind", "overlap");
    expect(hint).toHaveTextContent(/Overlaps existing notes/);
  });

  it("does not render Accept/Discard buttons on history cards", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    const { api } = await import("@/lib/api/client");
    await api.proposals.accept("prop-001", {});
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));

    // Patch fetch so /undo always fails. Other endpoints route through
    // the installed mock. The proposal genuinely stays dismissed
    // server-side, so the card won't reappear — the danger toast is
    // the only honest signal the user has.
    const installedFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/undo") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ code: "server_error", message: "Synthetic undo failure" }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      return installedFetch(input, init);
    });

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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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

  it("shortcuts are inert while focus is in an input", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <ReviewingPanel />);
    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
      { timeout: 5000 },
    );
    // Open edit-first to mount an input, focus it, dispatch `a` from it.
    const card = screen
      .getByText(/Proposed new note: error handling spec/)
      .closest("li") as HTMLElement;
    fireEvent.click(within(card).getByRole("button", { name: /^Edit first$/ }));
    const input = within(card).getByTestId("edit-first-path") as HTMLInputElement;
    input.focus();
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    // No accept happened — the panel is still up + the proposal is still in the queue.
    expect(screen.getByText(/Proposed new note: error handling spec/)).toBeInTheDocument();
    expect(within(card).getByTestId("edit-first-panel")).toBeInTheDocument();
  });
});

describe("ReviewingPanel — edit-first navigation", () => {
  it("invokes onEditProposal (and skips the inline panel) when a handler is supplied", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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

describe("ReviewingPanel — edit-first", () => {
  it("clicking Edit first reveals the inline edit panel for that card", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <ReviewingPanel />);

    const card = await waitFor(
      () => screen.getByText(/Proposed new note: error handling spec/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    const editBtn = within(card).getByRole("button", { name: /^Edit first$/ });
    fireEvent.click(editBtn);
    expect(within(card).getByTestId("edit-first-panel")).toBeInTheDocument();
    expect(editBtn).toHaveAttribute("aria-expanded", "true");
    // Toggle off — label is unchanged, aria-expanded carries the state.
    fireEvent.click(editBtn);
    expect(within(card).queryByTestId("edit-first-panel")).not.toBeInTheDocument();
    expect(editBtn).toHaveAttribute("aria-expanded", "false");
  });

  it("accept-with-edits hides the card and shows the Accepted with edits toast", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <ReviewingPanel />);

    const card = await waitFor(
      () => screen.getByText(/Proposed new note: error handling spec/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^Edit first$/ }));
    await waitFor(() => expect(within(card).getByTestId("edit-first-panel")).toBeInTheDocument());
    fireEvent.click(within(card).getByRole("button", { name: /Accept with my edits/ }));

    await waitFor(() =>
      expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument(),
    );
    expect(await screen.findByTestId("toast")).toHaveTextContent("Accepted with edits.");
  });

  it("accept-with-edits sends a single client-encrypted op in the request body", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));

    // Capture the body of the accept call.
    const captured: Record<string, unknown>[] = [];
    const installedFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/v1/proposals/prop-002/accept") && init?.method === "POST") {
        captured.push(JSON.parse(init.body as string));
      }
      return installedFetch(input, init);
    });

    render(() => <ReviewingPanel />);
    const card = await waitFor(
      () => screen.getByText(/Proposed new note: error handling spec/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^Edit first$/ }));
    await waitFor(() => expect(within(card).getByTestId("edit-first-panel")).toBeInTheDocument());

    // Edit the body so we can verify our edits made it through.
    const body = within(card).getByTestId("edit-first-body") as HTMLTextAreaElement;
    fireEvent.input(body, { target: { value: "My edited content goes here" } });
    fireEvent.click(within(card).getByRole("button", { name: /Accept with my edits/ }));

    await waitFor(() => expect(captured.length).toBe(1), { timeout: 5000 });
    const payload = captured[0] as {
      edited_ops?: Array<{ kind: string; payload_ciphertext: string }>;
    };
    expect(payload.edited_ops).toBeDefined();
    expect(payload.edited_ops?.length).toBe(1);
    expect(payload.edited_ops?.[0]?.kind).toBe("replace_body");
    // Real ciphertext, not empty placeholder — locks the contract shape
    // so the backend pass can land op-application without a wire change.
    expect(payload.edited_ops?.[0]?.payload_ciphertext.length ?? 0).toBeGreaterThan(20);
  });

  it("accepting a conflict-flagged proposal opens the ConflictDialog with the changed paragraphs", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    expect(within(dialog).getByTestId("conflict-changed-paragraphs")).toHaveTextContent(
      /para-mock-001/,
    );

    // Card was optimistically hidden during the failed accept; the
    // conflict dialog absorbs the failure (no toast), and we expect the
    // card to be restored to the queue once the conflict path runs.
    expect(screen.getByText(/Proposed paragraph rewrite/)).toBeInTheDocument();
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });

  it("ConflictDialog → Edit first closes the dialog and expands the card's edit panel", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    fireEvent.click(within(dialog).getByRole("button", { name: /^Edit first$/ }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    // Re-query the card — Solid's For may have replaced inner content.
    const refreshedCard = screen
      .getByText(/Proposed paragraph rewrite \(will conflict on accept\)/)
      .closest("li") as HTMLElement;
    await waitFor(() =>
      expect(within(refreshedCard).getByTestId("edit-first-panel")).toBeInTheDocument(),
    );
  });

  it("ConflictDialog → Cancel leaves the card pending in the queue without acting", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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
    // Card is still in the queue, no toast surfaced, no edit-first panel.
    expect(
      screen.getByText(/Proposed paragraph rewrite \(will conflict on accept\)/),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
    expect(screen.queryByTestId("edit-first-panel")).not.toBeInTheDocument();
  });

  it("ConflictDialog → Discard hides the card and shows the Discarded toast", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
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

  it("Cancel inside edit-first collapses the panel without acting", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <ReviewingPanel />);

    const card = await waitFor(
      () => screen.getByText(/Proposed new note: error handling spec/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^Edit first$/ }));
    await waitFor(() => expect(within(card).getByTestId("edit-first-panel")).toBeInTheDocument());

    fireEvent.click(within(card).getByRole("button", { name: /^Cancel$/ }));
    expect(within(card).queryByTestId("edit-first-panel")).not.toBeInTheDocument();
    expect(screen.getByText(/Proposed new note: error handling spec/)).toBeInTheDocument();
    expect(screen.queryByTestId("toast")).not.toBeInTheDocument();
  });
});

describe("ReviewingPanel — live updates", () => {
  it("refetches and surfaces a new card when proposal.created lands", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <ReviewingPanel />);
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });

    // Use the dev affordance to insert a fresh pending proposal into
    // the store and publish the corresponding event. Since the mock
    // emit helper synthesises an undecryptable body, the new card
    // will render with `body: null` — still a card, still counted.
    const { mockEmitProposal } = await import("@/lib/api/mock/handlers");
    mockEmitProposal();

    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(4), {
      timeout: 5000,
    });
  });

  it("refetches and drops the card when proposal.resolved fires for an unhidden id", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <ReviewingPanel />);
    await waitFor(
      () => expect(screen.getByText(/Proposed new note: error handling spec/)).toBeInTheDocument(),
      { timeout: 5000 },
    );

    // Resolve prop-002 server-side (mimicking another tab acting) and
    // publish the bus event. The panel should refetch and the card
    // should disappear without going through the local optimistic flow.
    const { api } = await import("@/lib/api/client");
    await api.proposals.dismiss("prop-002");
    publish({
      type: "proposal.resolved",
      proposal: {
        proposal_id: "prop-002",
        target_note_id: null,
        pairing_id: "pair-001",
        body_ciphertext: "",
        nonce: "",
        associated_data: "",
        status: "dismissed",
        created_at: new Date().toISOString(),
        resolved_at: new Date().toISOString(),
        resolution_reason_ciphertext: null,
      },
    });

    await waitFor(() =>
      expect(screen.queryByText(/Proposed new note: error handling spec/)).not.toBeInTheDocument(),
    );
  });

  it("history view does not subscribe to the bus", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    const { api } = await import("@/lib/api/client");
    await api.proposals.accept("prop-001", {});
    render(() => <ReviewingPanel view="history" />);
    await waitFor(
      () => expect(screen.getByText(/Proposed addition: latency simulator/)).toBeInTheDocument(),
      { timeout: 5000 },
    );

    // Mutate server-side without going through the API so the history
    // resource is genuinely stale, then publish the bus event. The
    // history view ignores it; no refetch, the existing card stays.
    publish({
      type: "proposal.created",
      proposal: {
        proposal_id: "prop-ghost",
        target_note_id: null,
        pairing_id: "pair-001",
        body_ciphertext: "",
        nonce: "",
        associated_data: "",
        status: "pending",
        created_at: new Date().toISOString(),
        resolved_at: null,
        resolution_reason_ciphertext: null,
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
