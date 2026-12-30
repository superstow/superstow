/**
 * Proposals shown in place on their note: only this note's, with a diff,
 * Accept and Discard; accept waits for unsaved typing; a conflict says what
 * to do instead of failing silently.
 */

import { fireEvent, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteProposals } from "@/components/notes/NoteProposals";
import type { Proposal } from "@/lib/api/types";
import { _resetKeyMovesForTests } from "@/lib/proposals/key-moved";
import { publish } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { moveSharedKey, SEED_ACCOUNT_ID, seed, store } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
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
  renderRouted(() => (
    <NoteProposals
      noteId={noteId}
      body="The original text."
      snapshotId={head()}
      canAccept={allowed()}
      onNoteChanged={opts.onNoteChanged ?? (() => {})}
    />
  ));
}

beforeEach(async () => {
  sessionStore.signOut();
  _resetKeyMovesForTests();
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
    // Each side apart, so neither reads with the other's words in it.
    const diff = screen.getByTestId("note-proposal-diff");
    const yours = within(diff).getByRole("group", { name: "Yours" });
    const agents = within(diff).getByRole("group", { name: "Agent's" });
    expect(yours).toHaveTextContent("The original text.");
    expect(yours).not.toHaveTextContent("latency simulator");
    expect(agents).toHaveTextContent("Proposed addition: latency simulator");
    expect(agents).not.toHaveTextContent("original");
  });

  // A move holds no text: compared with the note's, it would read as a rewrite.
  it("shows a move as its two places, settled in the queue", async () => {
    const [seeded] = (await transport.proposals.list("pending")).filter(
      (p) => p.target_note_id === "note-002",
    );
    const moving = { from: "inbox/plan", to: "work/plan" };
    vi.spyOn(transport.proposals, "list").mockResolvedValue([
      { ...(seeded as Proposal), move: {}, moving },
    ]);
    renderFor("note-002");
    const block = await screen.findByTestId("note-move-proposal");
    expect(block).toHaveTextContent(/inbox\/plan.*work\/plan/);
    expect(within(block).getByRole("link", { name: /review/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Accept" })).toBeNull();
    expect(screen.queryByTestId("note-proposal-diff")).toBeNull();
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

  // The pending list is shared, and opened again when a bridge's name changes.
  // A list read before the accept must not bring the proposal back.
  it("keeps an accepted proposal gone while the list is read again", async () => {
    renderFor("note-002");
    const accept = await screen.findByRole("button", { name: "Accept" });
    // The list read after the accept is slow to come back.
    vi.spyOn(transport.proposals, "list").mockReturnValue(new Promise(() => {}));
    fireEvent.click(accept);
    await screen.findByText("Proposal accepted.");
    const pairing = store.pairings.get("pair-001");
    if (!pairing) throw new Error("seeded pairing missing");
    pairing.label = "renamed";
    publish({ type: "bridge.connected", bridge_id: "pair-002" });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("note-proposal")).toBeNull();
  });

  it("opens its head with a capital for a bridge the list does not hold", async () => {
    const row = store.proposals.get("prop-001");
    if (row) row.pairing_id = "pair-unlisted";
    renderFor("note-002");
    const block = await screen.findByTestId("note-proposal");
    expect(block.getAttribute("aria-label")).toBe("Proposal from a bridge");
    expect(block.querySelector("header")?.textContent).toContain("PROPOSALA bridge");
  });

  it("waits for unsaved typing before an accept", async () => {
    renderFor("note-002", { canAccept: false });
    const accept = await screen.findByRole("button", { name: "Accept" });
    expect(accept).toBeDisabled();
    expect(accept.getAttribute("title")).toBe("Wait for your changes to save");
  });

  // After a disconnect or Re-secure, one sealed under the old shared key has
  // no Undo once settled: said before the press, not only after it.
  it("says before an accept that one on an older shared key cannot be undone", async () => {
    const row = store.proposals.get("prop-001");
    if (row) row.seal_key = 1;
    store.sharedKeyVersion = 2;
    renderFor("note-002");
    expect(await screen.findByTestId("note-proposal")).toHaveTextContent(
      /Accepting or discarding this can't be undone/,
    );
  });

  // A disconnect or Re-secure while its Undo shows takes the Undo away.
  it("discards in place, with Undo until the shared key moves", async () => {
    sessionStore.signIn(null, SEED_ACCOUNT_ID);
    const row = store.proposals.get("prop-001");
    if (row) row.seal_key = store.sharedKeyVersion;
    renderFor("note-002");
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByTestId("note-proposal")).toBeNull());
    expect(screen.getByText("Proposal discarded.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Undo" })).toBeInTheDocument();
    moveSharedKey();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo" })).toBeNull());
    expect(screen.getByText(/can't be undone/)).toBeInTheDocument();
  });

  it("explains a conflict instead of failing silently", async () => {
    renderFor("note-001");
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("changed after the agent read it");
    // Straight to its review, which merges it, not to the queue to go round again.
    expect(screen.getByRole("link", { name: "Open in review" })).toHaveAttribute(
      "href",
      "/reviewing/edit/prop-003",
    );
  });

  it("warns when the proposal was written against an older version", async () => {
    const row = store.proposals.get("prop-001");
    if (row) row.base_snapshot_id = "the-head-the-agent-read";
    renderFor("note-002", { snapshotId: "a-newer-head" });
    expect(await screen.findByText(/Written against an earlier version/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open it in review/ })).toHaveAttribute(
      "href",
      "/reviewing/edit/prop-001",
    );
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

  /** The note's head as the server holds it now. */
  function serverHead(snapshotId: string, body: string) {
    return vi
      .spyOn(transport.notes, "readBody")
      .mockResolvedValue({ noteId: "note-002", snapshotId, opCount: 0, body });
  }

  function agentRead(snapshotId: string) {
    const row = store.proposals.get("prop-001");
    if (row) row.base_snapshot_id = snapshotId;
  }

  it("does not warn when only a re-seal moved the head", async () => {
    // A share or a rotation re-seals the head: a new snapshot id, the same
    // text. The agent read one id and the page shows the other, either way
    // round, and the server says the text has not moved.
    agentRead("the-head-the-agent-read");
    serverSays(false);
    serverHead("the-head-the-agent-read", "The original text.");
    renderFor("note-002", { snapshotId: "the-same-text-re-sealed" });
    await screen.findByTestId("note-proposal");
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText(/Written against an earlier version/)).toBeNull();
  });

  it("warns when the server says the text moved since the agent read it", async () => {
    agentRead("the-head-the-agent-read");
    serverSays(true);
    renderFor("note-002", { snapshotId: "a-newer-head" });
    expect(await screen.findByText(/Written against an earlier version/)).toBeTruthy();
    expect(screen.getByRole("link", { name: /Open it in review/ })).toHaveAttribute(
      "href",
      "/reviewing/edit/prop-001",
    );
  });

  it("warns when the page is behind an edit the agent read", async () => {
    // Another device saved new text and the agent read it, but this page
    // still shows the text before it. The server compares the agent's read
    // with its own head and finds nothing; the page shows other text.
    agentRead("the-other-devices-save");
    serverSays(false);
    serverHead("the-other-devices-save", "Text another device wrote.");
    renderFor("note-002", { snapshotId: "the-head-this-page-read" });
    expect(await screen.findByText(/Written against an earlier version/)).toBeTruthy();
  });

  it("warns when it cannot tell what the server holds", async () => {
    agentRead("the-other-devices-save");
    serverSays(false);
    vi.spyOn(transport.notes, "readBody").mockRejectedValue(new Error("offline"));
    renderFor("note-002", { snapshotId: "the-head-this-page-read" });
    expect(await screen.findByText(/Written against an earlier version/)).toBeTruthy();
  });

  it("does not read the note when the agent read what the page shows", async () => {
    agentRead("head");
    serverSays(false);
    const read = serverHead("head", "The original text.");
    renderFor("note-002", { snapshotId: "head" });
    await screen.findByTestId("note-proposal");
    expect(read).not.toHaveBeenCalled();
  });

  it("warns once a save here moves the page past what the agent read", async () => {
    agentRead("the-head-the-agent-read");
    serverSays(false);
    serverHead("the-head-the-agent-read", "The original text.");
    const [shown, setShown] = createSignal("the-same-text-re-sealed");
    renderFor("note-002", { snapshotId: shown });
    await screen.findByTestId("note-proposal");
    await new Promise((r) => setTimeout(r, 20));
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
