/**
 * Integration test: render PendingProposalsRow against the seeded
 * mock, assert it shows the live count + conflicted secondary, and
 * verify it refetches in response to mock-bus events.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PendingProposalsRow } from "@/components/chrome/PendingProposalsRow";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { _resetMockBusForTests, publish } from "@/lib/api/mock/ws";
import { sessionStore } from "@/lib/session";

function renderRow() {
  const history = createMemoryHistory();
  history.set({ value: "/" });
  return render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={(): JSX.Element => <PendingProposalsRow />} />
    </MemoryRouter>
  ));
}

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  _resetMockBusForTests();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
  _resetMockBusForTests();
});

describe("PendingProposalsRow", () => {
  it("renders the pending count for the seeded proposals", async () => {
    renderRow();
    await waitFor(() => {
      expect(screen.getByTestId("pending-count")).toHaveTextContent("3");
    });
  });

  it("surfaces a conflicted secondary line when a pending proposal has an overlap hint", async () => {
    renderRow();
    await waitFor(() => {
      expect(screen.getByTestId("pending-count")).toBeInTheDocument();
    });
    // prop-001 carries an overlap hint in the seed, so the conflicted
    // counter should report 1.
    expect(screen.getByTestId("conflicted-count")).toHaveTextContent("1");
  });

  it("refetches and drops the count when a proposal resolves over the bus", async () => {
    renderRow();
    await waitFor(() => {
      expect(screen.getByTestId("pending-count")).toHaveTextContent("3");
    });
    // Resolve one server-side, then notify subscribers — the row owns
    // its own resource and should refetch on the event.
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
    await waitFor(() => {
      expect(screen.getByTestId("pending-count")).toHaveTextContent("2");
    });
  });

  it("hides itself entirely when the queue is empty", async () => {
    // Clear the seeded queue before mounting so the resource resolves to 0.
    await api.proposals.accept("prop-001", {});
    await api.proposals.dismiss("prop-002");
    await api.proposals.dismiss("prop-003");
    renderRow();
    // The row mounts but renders nothing once the resource resolves.
    // Drive a refetch-equivalent through the bus so we don't have to
    // race the initial resource — publishing a resolved event makes the
    // row refetch, and we then poll for the testid to be absent.
    await waitFor(() =>
      expect(screen.queryByTestId("pending-proposals-row")).not.toBeInTheDocument(),
    );
  });
});
