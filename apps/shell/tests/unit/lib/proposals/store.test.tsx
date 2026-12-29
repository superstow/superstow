/**
 * Every surface that shows the pending proposals reads one shared list. An
 * agent's proposal used to cost a list read per mounted surface, and a read of
 * the bridges with each; now it costs one list read, and a bridge read only
 * when the event names a bridge the page does not know yet.
 */

import { screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteTabs } from "@/components/chrome/NoteTabs";
import { TopBar } from "@/components/chrome/TopBar";
import { WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { NoteProposals } from "@/components/notes/NoteProposals";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import type { Proposal, WsEvent } from "@/lib/api/types";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { _resetNoticesForTests } from "@/lib/notices/store";
import { _resetPendingCountForTests } from "@/lib/proposals/pending-count";
import { _resetMockBusForTests, publish } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { type FakePairing, nowIso, seed, store } from "../../../support/fake-transport";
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
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStore.signOut();
  lockForTest();
  localStorage.clear();
});

/** The top bar (badge and notices), the queue and a note's own panel. */
function renderEverySurface() {
  renderRouted(
    () => (
      <WorkspaceUiProvider value={createWorkspaceUi()}>
        <TopBar statusRef={() => {}} />
        <ReviewingPanel />
        <NoteProposals
          noteId="note-002"
          body="The original text."
          snapshotId="head"
          canAccept={true}
          onNoteChanged={() => {}}
        />
      </WorkspaceUiProvider>
    ),
    "/welcome",
  );
}

/** An agent's new proposal on note-002, from `bridge`. */
function propose(id: string, bridge: string): void {
  store.proposals.set(id, {
    proposal_id: id,
    target_note_id: "note-002",
    pairing_id: bridge,
    body: `Proposal ${id}`,
    status: "pending",
    created_at: nowIso(),
    resolved_at: null,
    resolution_reason_ciphertext: null,
    auto_accepted: false,
  });
  publish({
    type: "proposal.created",
    bridge_id: bridge,
    proposal: { proposal_id: id, status: "pending" } as Proposal,
  } as WsEvent);
}

describe("the shared pending proposals", () => {
  it("one agent proposal costs one list read, and no bridge read, whatever shows it", async () => {
    renderEverySurface();
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });
    await screen.findByTestId("note-proposal");
    const lists = vi.spyOn(transport.proposals, "list");
    const bridges = vi.spyOn(transport.bridges, "list");

    propose("prop-live", "pair-001");

    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(4));
    await waitFor(() => expect(screen.getAllByTestId("note-proposal")).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole("link", { name: "4 to review" })).toBeTruthy());
    expect(lists).toHaveBeenCalledTimes(1);
    expect(bridges).not.toHaveBeenCalled();
  });

  it("reads the bridges again for a bridge it does not know, once", async () => {
    renderEverySurface();
    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(3), {
      timeout: 5000,
    });
    store.pairings.set("pair-002", {
      ...(store.pairings.get("pair-001") as FakePairing),
      pairing_id: "pair-002",
      label: "dev-vps",
    });
    const bridges = vi.spyOn(transport.bridges, "list");

    propose("prop-new-bridge", "pair-002");

    await waitFor(() => expect(screen.getAllByTestId("proposal-card")).toHaveLength(4));
    // The card and the note's panel both name it once the list is read again.
    await waitFor(() => expect(screen.getAllByText("dev-vps").length).toBeGreaterThanOrEqual(2));
    expect(bridges).toHaveBeenCalledTimes(1);
  });

  // No event names the proposals a purge erased, so the list of notes tells.
  it("drops a purged note's proposals, and reads nothing more for any other change", async () => {
    renderEverySurface();
    // The notes list is read only where something shows it.
    renderRouted(() => <NoteTabs />, "/welcome");
    await screen.findByTestId("note-proposal", undefined, { timeout: 5000 });
    const lists = vi.spyOn(transport.proposals, "list");
    const notes = vi.spyOn(transport.notes, "list");

    await transport.notes.delete("note-002");
    await waitFor(() => expect(notes).toHaveBeenCalledTimes(1));
    await notes.mock.results[0]?.value;
    expect(lists).not.toHaveBeenCalled();

    await transport.notes.purge("note-002");
    await waitFor(() => expect(screen.queryByTestId("note-proposal")).toBeNull());
    expect(screen.getAllByTestId("proposal-card")).toHaveLength(2);
    expect(lists).toHaveBeenCalledTimes(1);
  });

  it("opening one proposal reads the list once and opens only that one", async () => {
    const lists = vi.spyOn(transport.proposals, "list");
    const bridges = vi.spyOn(transport.bridges, "list");
    const opens = vi.spyOn(transport.proposals, "readBody");
    renderRouted(() => <ReviewEditorPanel proposalId="prop-002" />, "/reviewing/edit/prop-002");
    await screen.findByTestId("review-accept", undefined, { timeout: 5000 });
    expect(lists).toHaveBeenCalledTimes(1);
    expect(bridges).toHaveBeenCalledTimes(1);
    expect(opens).toHaveBeenCalledTimes(1);
    expect(opens.mock.calls[0]?.[0].proposal_id).toBe("prop-002");
  });
});
