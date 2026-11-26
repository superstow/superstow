/**
 * Proposals shown in place on their note: only this note's, with a diff,
 * Accept and Discard; accept waits for unsaved typing; a conflict says what
 * to do instead of failing silently.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteProposals } from "@/components/notes/NoteProposals";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

function renderFor(
  noteId: string,
  opts: {
    canAccept?: boolean | (() => boolean);
    onNoteChanged?: () => void;
    snapshotId?: string | (() => string);
  } = {},
) {
  const canAccept = opts.canAccept ?? true;
  const allowed = typeof canAccept === "function" ? canAccept : () => canAccept;
  const shown = opts.snapshotId ?? "head";
  const head = typeof shown === "function" ? shown : () => shown;
  render(() => (
    <MemoryRouter>
      <Route
        path="*"
        component={() => (
          <NoteProposals
            noteId={noteId}
            body="The original text."
            snapshotId={head()}
            canAccept={allowed()}
            onNoteChanged={opts.onNoteChanged ?? (() => {})}
          />
        )}
      />
    </MemoryRouter>
  ));
}

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  await unlockForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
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

  it("warns when the proposal was written against an older version", async () => {
    const row = store.proposals.get("prop-001");
    if (row) row.base_snapshot_id = "the-head-the-agent-read";
    renderFor("note-002", { snapshotId: "a-newer-head" });
    expect(await screen.findByText(/Written against an earlier version/)).toBeTruthy();
  });

  it("does not warn when the agent read the version shown", async () => {
    const row = store.proposals.get("prop-001");
    if (row) row.base_snapshot_id = "head";
    renderFor("note-002", { snapshotId: "head" });
    await screen.findByTestId("note-proposal");
    expect(screen.queryByText(/Written against an earlier version/)).toBeNull();
  });
  /** The server's word on prop-001: whether the note's text moved since the
   *  agent read it (a stale_read hint) or not (no hints). */
  function serverSays(moved: boolean) {
    const list = transport.proposals.list.bind(transport.proposals);
    vi.spyOn(transport.proposals, "list").mockImplementation(async (status) =>
      (await list(status)).map((p) =>
        p.proposal_id !== "prop-001"
          ? p
          : {
              ...p,
              hints: moved
                ? [{ kind: "stale_read" as const, note_id: "note-002", note_path: "" }]
                : [],
            },
      ),
    );
  }

  it("does not warn when only a re-seal moved the head", async () => {
    // A share or a rotation re-seals the head: a new snapshot id, the same
    // text. The agent read one id and the page shows the other, either way
    // round, and the server says the text has not moved.
    const row = store.proposals.get("prop-001");
    if (row) row.base_snapshot_id = "the-head-the-agent-read";
    serverSays(false);
    renderFor("note-002", { snapshotId: "the-same-text-re-sealed" });
    await screen.findByTestId("note-proposal");
    expect(screen.queryByText(/Written against an earlier version/)).toBeNull();
  });

  it("warns when the server says the text moved since the agent read it", async () => {
    const row = store.proposals.get("prop-001");
    if (row) row.base_snapshot_id = "the-head-the-agent-read";
    serverSays(true);
    renderFor("note-002", { snapshotId: "a-newer-head" });
    expect(await screen.findByText(/Written against an earlier version/)).toBeTruthy();
  });

  it("warns once a save here moves the page past what the agent read", async () => {
    const row = store.proposals.get("prop-001");
    if (row) row.base_snapshot_id = "the-head-the-agent-read";
    serverSays(false);
    const [shown, setShown] = createSignal("the-same-text-re-sealed");
    renderFor("note-002", { snapshotId: shown });
    await screen.findByTestId("note-proposal");
    expect(screen.queryByText(/Written against an earlier version/)).toBeNull();
    setShown("typed-here");
    expect(await screen.findByText(/Written against an earlier version/)).toBeTruthy();
  });

  it("withdraws Undo once you type over the accepted text", async () => {
    const [canAccept, setCanAccept] = createSignal(true);
    renderFor("note-002", { canAccept });
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    await screen.findByText("Proposal accepted.");
    setCanAccept(false);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).toBeNull());
  });

  it("says when an undo fails", async () => {
    renderFor("note-002");
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    await screen.findByText("Proposal accepted.");
    vi.spyOn(transport.proposals, "undo").mockRejectedValueOnce(new Error("Too late to undo."));
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Too late to undo.");
    vi.restoreAllMocks();
  });
});

describe("NoteProposals, from a bridge kept on an old key", () => {
  it("says so, offers Disconnect, and will not accept", async () => {
    const noteId = [...store.proposals.values()].find((p) => p.target_note_id)?.target_note_id;
    const rows = await transport.proposals.list("pending");
    vi.spyOn(transport.proposals, "list").mockResolvedValue(
      rows.map((p) => ({ ...p, kept_behind: true as const })),
    );
    renderFor(noteId as string);
    await waitFor(() => expect(screen.getByTestId("kept-behind")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: /Accept/ })).toBeDisabled();
  });
});
