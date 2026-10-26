/**
 * Proposals shown in place on their note: only this note's, with a diff,
 * Accept and Discard; accept waits for unsaved typing; a conflict says what
 * to do instead of failing silently.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteProposals } from "@/components/notes/NoteProposals";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install } from "../../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../../support/unlock";

function renderFor(noteId: string, opts: { canAccept?: boolean; onNoteChanged?: () => void } = {}) {
  render(() => (
    <MemoryRouter>
      <Route
        path="*"
        component={() => (
          <NoteProposals
            noteId={noteId}
            body="The original text."
            canAccept={opts.canAccept ?? true}
            onNoteChanged={opts.onNoteChanged ?? (() => {})}
          />
        )}
      />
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

describe("NoteProposals", () => {
  it("shows only the proposals for this note, with the change", async () => {
    renderFor("note-002");
    const blocks = await screen.findAllByTestId("note-proposal");
    expect(blocks).toHaveLength(1);
    const diff = screen.getByTestId("note-proposal-diff");
    const added = [...diff.querySelectorAll("ins")].map((e) => e.textContent).join("");
    const removed = [...diff.querySelectorAll("del")].map((e) => e.textContent).join("");
    expect(added).toContain("latency simulator");
    expect(removed).toContain("original");
  });

  it("shows nothing for a note without proposals", async () => {
    renderFor("note-003");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("note-proposal")).toBeNull();
  });

  it("accepts in place and reloads the note", async () => {
    const onNoteChanged = vi.fn();
    renderFor("note-002", { onNoteChanged });
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    await waitFor(() => expect(screen.queryByTestId("note-proposal")).toBeNull());
    expect(onNoteChanged).toHaveBeenCalledOnce();
    expect(screen.getByText("Proposal accepted.")).toBeTruthy();
    const pending = await transport.proposals.list("pending");
    expect(pending.some((p) => p.proposal_id === "prop-001")).toBe(false);
  });

  it("waits for unsaved typing before an accept", async () => {
    renderFor("note-002", { canAccept: false });
    const accept = await screen.findByRole("button", { name: "Accept" });
    expect(accept).toBeDisabled();
    expect(accept.getAttribute("title")).toBe("Wait for your changes to save");
  });

  it("discards in place", async () => {
    renderFor("note-002");
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByTestId("note-proposal")).toBeNull());
    expect(screen.getByText("Proposal discarded.")).toBeTruthy();
  });

  it("explains a conflict instead of failing silently", async () => {
    renderFor("note-001");
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("changed after the agent read it");
    expect(screen.getByTestId("note-proposal")).toBeTruthy();
  });
});
