/**
 * Integration test: render PendingProposalsRow against the seeded fake
 * engine, assert it shows the live pending count, and verify it
 * refetches in response to bus events.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PendingProposalsRow } from "@/components/chrome/PendingProposalsRow";
import { publish } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { install, nowIso, store } from "../../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../../support/unlock";

function renderRow() {
  const history = createMemoryHistory();
  history.set({ value: "/" });
  return render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={(): JSX.Element => <PendingProposalsRow />} />
    </MemoryRouter>
  ));
}

beforeEach(async () => {
  sessionStore.signOut();
  install();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("PendingProposalsRow", () => {
  it("renders the pending count for the seeded proposals", async () => {
    renderRow();
    await waitFor(() => {
      expect(screen.getByTestId("pending-count")).toHaveTextContent("3");
    });
  });

  it("renders no conflicted secondary line — the desktop wire carries no hints", async () => {
    renderRow();
    await waitFor(() => {
      expect(screen.getByTestId("pending-count")).toHaveTextContent("3");
    });
    // desktop wire: ProposalWire has no `hints`, so no pending proposal can
    // ever be counted as conflicted and the warning badge never renders.
    expect(screen.queryByTestId("conflicted-count")).toBeNull();
  });

  it("refetches and drops the count when a proposal resolves over the bus", async () => {
    renderRow();
    await waitFor(() => {
      expect(screen.getByTestId("pending-count")).toHaveTextContent("3");
    });
    // Resolve one in the engine's store (arranging history, not exercising
    // the dismiss flow), then notify subscribers the way the engine emits —
    // the row owns its own resource and should refetch on the event.
    const resolved = store.proposals.get("prop-002");
    if (!resolved) throw new Error("seed is missing prop-002");
    resolved.status = "dismissed";
    resolved.resolved_at = nowIso();
    publish({
      type: "proposal.resolved",
      proposal: {
        proposal_id: resolved.proposal_id,
        target_note_id: resolved.target_note_id,
        pairing_id: resolved.pairing_id,
        body_ciphertext: "fake-sealed",
        nonce: "",
        associated_data: "",
        status: resolved.status,
        created_at: resolved.created_at,
        resolved_at: resolved.resolved_at,
        resolution_reason_ciphertext: null,
        auto_accepted: false,
      },
    });
    await waitFor(() => {
      expect(screen.getByTestId("pending-count")).toHaveTextContent("2");
    });
  });

  it("hides itself entirely when the queue is empty", async () => {
    // Arrange every seeded proposal as already-resolved history before
    // mounting, so the row's own fetch resolves to an empty pending list.
    for (const p of store.proposals.values()) {
      p.status = "dismissed";
      p.resolved_at = nowIso();
    }
    renderRow();
    // Let the fetch settle, then assert the row stayed hidden — mounting
    // with an empty queue must never flash a "0 pending" row.
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("pending-proposals-row")).not.toBeInTheDocument();
  });
});
