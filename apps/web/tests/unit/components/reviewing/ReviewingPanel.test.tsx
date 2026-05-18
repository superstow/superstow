/**
 * Integration test: render ReviewingPanel against the seeded mock,
 * exercise pending + history views, decryption path, empty state, and
 * the no-key unauthorised redirect.
 */

import { render, screen, waitFor } from "@solidjs/testing-library";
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
});
