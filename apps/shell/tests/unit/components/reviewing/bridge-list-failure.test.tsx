/**
 * When the list of bridges will not load, nothing that names or judges a
 * proposal's bridge is shown: a bridge missing from a list that never arrived
 * is not a bridge that was disconnected. Each surface fails its load as it
 * did when it read the bridges itself, and the queue fails on its own read
 * even while the badge holds an older list.
 */

import { screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TopBar } from "@/components/chrome/TopBar";
import { WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { NoteProposals } from "@/components/notes/NoteProposals";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import type { NoteMetadata, Proposal } from "@/lib/api/types";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { _resetNoticesForTests } from "@/lib/notices/store";
import { _resetPendingCountForTests } from "@/lib/proposals/pending-count";
import { _resetMockBusForTests, publish } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { nowIso, seed, store } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi } from "../../../support/workspace-ui";

beforeEach(async () => {
  localStorage.clear();
  sessionStore.signOut();
  seed();
  _resetMockBusForTests();
  _resetNotesStoreForTests();
  _resetPendingCountForTests();
  _resetNoticesForTests();
  await unlockForTest();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStore.signOut();
  lockForTest();
  localStorage.clear();
});

/** Every pending proposal from a bridge kept on an old key: the case where
 *  "gone" decides whether Disconnect is offered. */
async function allKeptBehind(): Promise<void> {
  const rows = await transport.proposals.list("pending");
  vi.spyOn(transport.proposals, "list").mockImplementation(async (status) =>
    status === "pending" ? rows.map((p) => ({ ...p, kept_behind: true as const })) : [],
  );
}

const bridgesFail = () =>
  vi.spyOn(transport.bridges, "list").mockRejectedValue(new Error("502 from /bridges"));

function expectNoDisconnectedClaim(): void {
  expect(screen.queryByText(/Disconnected\. Approve it again/)).toBeNull();
  expect(screen.queryByTestId("kept-behind")).toBeNull();
}

describe("a bridge list that will not load", () => {
  it("fails the queue's load, and no card says its bridge is gone", async () => {
    await allKeptBehind();
    bridgesFail();
    renderRouted(() => <ReviewingPanel />, "/reviewing");
    await screen.findByText("Couldn't load proposals.", undefined, { timeout: 5000 });
    expect(screen.queryByTestId("proposal-card")).toBeNull();
    expectNoDisconnectedClaim();
  });

  it("shows no landed note cards in the queue", async () => {
    const landed: NoteMetadata = {
      note_id: "note_landed01",
      path: "journal/2026-10-29",
      frontmatter: {},
      structure: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      deleted_at: null,
      origin: { pairing_id: "pair-001" },
      kept_behind: true,
    };
    const list = transport.notes.list.bind(transport.notes);
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => [
      ...(await list(opts)),
      landed,
    ]);
    bridgesFail();
    renderRouted(() => <ReviewingPanel />, "/reviewing");
    await screen.findByText("Couldn't load proposals.", undefined, { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("landed-outside-card")).toBeNull();
  });

  it("fails History's load", async () => {
    const row = store.proposals.get("prop-001");
    if (row) {
      row.status = "accepted";
      row.resolved_at = nowIso();
    }
    bridgesFail();
    renderRouted(() => <ReviewingPanel view="history" />, "/reviewing/history");
    await screen.findByText("Couldn't load proposals.", undefined, { timeout: 5000 });
    expect(screen.queryByTestId("proposal-card")).toBeNull();
  });

  it("fails the review editor's load", async () => {
    await allKeptBehind();
    bridgesFail();
    renderRouted(() => <ReviewEditorPanel proposalId="prop-001" />, "/reviewing/edit/prop-001");
    await screen.findByText("Couldn't load the proposal.", undefined, { timeout: 5000 });
    expectNoDisconnectedClaim();
  });

  it("shows nothing in a note's own panel", async () => {
    await allKeptBehind();
    const bridges = bridgesFail();
    renderRouted(() => (
      <NoteProposals
        noteId="note-002"
        body="The original text."
        snapshotId="head"
        canAccept={true}
        onNoteChanged={() => {}}
      />
    ));
    await waitFor(() => expect(bridges).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("note-proposal")).toBeNull();
    expectNoDisconnectedClaim();
  });

  it("lets the queue load once a later read of both lands", async () => {
    const bridges = bridgesFail();
    renderRouted(() => <ReviewingPanel />, "/reviewing");
    await screen.findByText("Couldn't load proposals.", undefined, { timeout: 5000 });
    bridges.mockRestore();
    publish({ type: "proposal.created", proposal: { proposal_id: "prop-001" } as Proposal });
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3));
    expect(screen.queryByText("Couldn't load proposals.")).toBeNull();
  });
});

describe("the queue's own read", () => {
  it("fails the queue even while the badge holds an older list", async () => {
    renderRouted(
      () => (
        <WorkspaceUiProvider value={createWorkspaceUi()}>
          <TopBar statusRef={() => {}} />
        </WorkspaceUiProvider>
      ),
      "/welcome",
    );
    await screen.findByRole("link", { name: "3 to review" }, { timeout: 5000 });
    vi.spyOn(transport.proposals, "list").mockRejectedValue(new Error("502 from /proposals"));
    renderRouted(() => <ReviewingPanel />, "/reviewing");
    await screen.findByText("Couldn't load proposals.", undefined, { timeout: 5000 });
    expect(screen.queryByTestId("proposal-card")).toBeNull();
  });
});
