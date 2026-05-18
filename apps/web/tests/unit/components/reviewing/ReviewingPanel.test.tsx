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
import { clearContentKey, deriveContentKey, setContentKey } from "@/lib/crypto";
import { clearBearer } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  clearContentKey();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
  clearContentKey();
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
    expect(cards.length).toBe(2);
  });

  it("renders the empty state when no proposals are pending", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    // Pre-resolve both seeded proposals via the mock API so the list comes
    // back empty for the pending view.
    const { api } = await import("@/lib/api/client");
    await api.proposals.accept("prop-001", {});
    await api.proposals.dismiss("prop-002");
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

describe("ReviewingPanel — edit-first", () => {
  it("clicking Edit first reveals the inline edit panel for that card", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <ReviewingPanel />);

    const card = await waitFor(
      () => screen.getByText(/Proposed new note: error handling spec/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    fireEvent.click(within(card).getByRole("button", { name: /^Edit first$/ }));
    expect(within(card).getByTestId("edit-first-panel")).toBeInTheDocument();
    // Toggle off.
    fireEvent.click(within(card).getByRole("button", { name: /^Hide edit$/ }));
    expect(within(card).queryByTestId("edit-first-panel")).not.toBeInTheDocument();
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
