/**
 * Integration test: render ReviewEditorPanel (editor review mode) against
 * the seeded fake transport inside a MemoryRouter. Covers load + ribbon, draft
 * rehydration, and the accept / discard flows (which materialise or dismiss
 * the proposal, clear the working copy, and return to the queue).
 */

import { MemoryRouter, Route, useParams } from "@solidjs/router";
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { createRoot, type JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { takeCarried } from "@/components/reviewing/left-note";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { resetReviewFilter, setReviewFilter } from "@/components/reviewing/review-filter";
import { ALONGSIDE_START, CLASH_AGENT, CLASH_END, CLASH_START } from "@/lib/diff/merge3";
import { _resetNotesStoreForTests, createNotesStore, enableNotesOnClient } from "@/lib/notes/store";
import { _resetMockBusForTests } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { memoryHistoryAt, renderRoutes } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi, renderWithUi } from "../../../support/workspace-ui";

function PanelAtParam(): JSX.Element {
  const params = useParams<{ id: string }>();
  return <ReviewEditorPanel proposalId={params.id} />;
}

/** The queue, and the editor at a proposal's id. */
const reviewRoutes = () => (
  <>
    <Route
      path="/reviewing"
      component={(): JSX.Element => <div data-testid="queue-sentinel">QUEUE</div>}
    />
    <Route path="/reviewing/edit/:id" component={PanelAtParam} />
  </>
);

function renderAt(proposalId: string) {
  return renderRoutes(`/reviewing/edit/${proposalId}`, reviewRoutes);
}

/** Like renderAt, but inside a WorkspaceUiProvider so the shell-drawer rail renders. */
function renderAtInShell(proposalId: string) {
  const ui = createWorkspaceUi();
  const history = memoryHistoryAt(`/reviewing/edit/${proposalId}`);
  const utils = renderWithUi(ui, () => (
    <MemoryRouter history={history}>{reviewRoutes()}</MemoryRouter>
  ));
  return { ui, ...utils };
}

/** Waits for a proposal's review to load, in whichever view it opens. */
const reviewOpen = () => screen.findByTestId("review-accept", undefined, { timeout: 5000 });

/** Waits for an edit proposal's review, which opens in Changes. */
const changesOpen = () => screen.findByTestId("suggestion-view", undefined, { timeout: 5000 });

/** Opens the editor of an edit proposal's review. */
async function openResult(): Promise<HTMLElement> {
  await changesOpen();
  fireEvent.click(screen.getByRole("button", { name: /^Result$/ }));
  return screen.getByTestId("review-editor-surface");
}

beforeEach(() => {
  sessionStore.signOut();
  lockForTest();
  // Fresh in-memory draft backend per test (jsdom has no IndexedDB).
  _resetMockBusForTests();
  _resetNotesStoreForTests();
  // Notices an earlier test's editor left for a queue it never showed.
  takeCarried();
  resetReviewFilter();
  seed();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  _resetNotesStoreForTests();
  vi.restoreAllMocks();
});

describe("ReviewEditorPanel — load + ribbon", () => {
  it("loads the proposal into the editor with queue position and actions", async () => {
    await unlockForTest();
    renderAt("prop-001");
    await changesOpen();
    expect(screen.getByText(/of 3/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Back to queue/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Accept$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Discard$/ })).toBeInTheDocument();
  });

  // The editor counts its place and steps in the queue as the queue shows it.
  it.each([
    { name: "unfiltered", badges: [], shown: "3 of 3", prev: "error handling spec" },
    { name: "edits only", badges: ["edit" as const], shown: "2 of 2", prev: "latency simulator" },
  ])("counts its place in the queue as filtered ($name)", async ({ badges, shown, prev }) => {
    setReviewFilter({ sources: new Set(), badges: new Set(badges), sort: "oldest" });
    await unlockForTest();
    renderAt("prop-003");
    await reviewOpen();
    const place = (text: string) => (_: string, el: Element | null) =>
      el?.tagName === "SPAN" && el.classList.contains("font-mono") && el.textContent === text;
    expect(screen.getByText(place(shown))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next proposal" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Previous proposal" }));
    expect(
      await screen.findByText(new RegExp(prev), undefined, { timeout: 5000 }),
    ).toBeInTheDocument();
  });

  it("keeps Discard and Accept together on a toolbar that wraps when narrow", async () => {
    await unlockForTest();
    renderAt("prop-001");
    await changesOpen();
    const accept = screen.getByRole("button", { name: /^Accept$/ });
    const discard = screen.getByRole("button", { name: /^Discard$/ });
    const ribbon = screen.getByRole("button", { name: /Back to queue/ }).parentElement;
    // The pair moves to a new line as one, so a phone never strands Accept
    // past the edge or splits it from Discard. jsdom does no layout, so this
    // checks the structure and the narrow-screen wrap the layout relies on.
    const actions = accept.parentElement;
    expect(actions).not.toBe(ribbon);
    expect(actions).toContainElement(discard);
    expect(actions?.parentElement).toBe(ribbon);
    expect(ribbon?.classList.contains("max-md:flex-wrap")).toBe(true);
  });

  it("shows an existing working copy in Changes and in the editor, and stores none by itself", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-001",
      body: "REHYDRATED DRAFT BODY",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    const first = renderAt("prop-001");
    expect(await changesOpen()).toHaveTextContent("REHYDRATED DRAFT BODY");
    expect(await openResult()).toHaveTextContent("REHYDRATED DRAFT BODY");
    first.unmount();

    await transport.drafts.delete("prop-001");
    const second = renderAt("prop-001");
    await openResult();
    second.unmount();
    // Leaving flushes a pending save, behind the saves queued before it.
    await new Promise((r) => setTimeout(r, 50));
    expect(await transport.drafts.load("prop-001")).toBeNull();
  });

  it("shows a not-found state for an unknown proposal", async () => {
    await unlockForTest();
    renderAt("prop-does-not-exist");
    await waitFor(() => expect(screen.getByText(/no longer pending/)).toBeInTheDocument(), {
      timeout: 5000,
    });
  });

  it("rehydrates draft frontmatter in the rail; accept applies the proposal's own frontmatter", async () => {
    await unlockForTest();
    // prop-002 is a new-note proposal; seed a draft carrying frontmatter.
    await transport.drafts.save({
      proposalId: "prop-002",
      body: "draft body",
      frontmatter: { source: "https://example.test" },
      path: null,
      updatedAt: 1,
    });
    renderAtInShell("prop-002");
    await reviewOpen();
    // The draft seeds the working copy's frontmatter.
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Value of source" })).toHaveValue(
        "https://example.test",
      ),
    );

    const updateSpy = vi.spyOn(transport.notes, "updateMetadata");
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    // The accept carries the rail's frontmatter, which is applied to the new
    // note — no client-side updateMetadata follow-up.
    // Before this worked, the reviewer's working-copy edits were dropped and
    // the note silently took the proposal row's frontmatter instead.
    expect(updateSpy).not.toHaveBeenCalled();
    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    expect(created?.frontmatter).toEqual({ source: "https://example.test" });
    // And the reviewer's body, not the proposal's ("Proposed new note: ...").
    expect((await transport.notes.readBody(created?.note_id ?? "")).body).toBe("draft body");
  });
});

describe("ReviewEditorPanel — IndexedDB unavailable", () => {
  it("opens from the proposal when the working copy cannot be read", async () => {
    await unlockForTest();
    const uncaught: unknown[] = [];
    const onWindowError = (e: ErrorEvent) => {
      uncaught.push(e.error ?? e.message);
      e.preventDefault();
    };
    const onProcessError = (e: unknown) => uncaught.push(e);
    window.addEventListener("error", onWindowError);
    process.on("unhandledRejection", onProcessError);
    process.on("uncaughtException", onProcessError);
    onTestFinished(() => {
      window.removeEventListener("error", onWindowError);
      process.off("unhandledRejection", onProcessError);
      process.off("uncaughtException", onProcessError);
    });
    const failure = new DOMException("denied", "UnknownError");
    vi.spyOn(transport.drafts, "load").mockRejectedValue(failure);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    renderAt("prop-001");

    await openResult();
    expect(screen.getByTestId("review-editor-surface")).toHaveTextContent(
      "Proposed addition: latency simulator",
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("working copy"), failure);
    expect(uncaught).toEqual([]);
  });

  /** Types `text` into the review editor and waits out the draft debounce. */
  async function typeAndWaitForSave(text: string) {
    const editable = screen
      .getByTestId("review-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]");
    if (!editable) throw new Error("editor contenteditable not found");
    editable.textContent = `${editable.textContent ?? ""} ${text}`;
    fireEvent.input(editable, { bubbles: true });
    await new Promise((r) => setTimeout(r, 1300));
  }

  it("101: a read that fails once leaves the stored draft alone", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-001",
      body: "MY REAL DRAFT",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    const load = transport.drafts.load.bind(transport.drafts);
    vi.spyOn(transport.drafts, "load")
      .mockRejectedValueOnce(new DOMException("busy", "UnknownError"))
      .mockImplementation(load);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    renderAt("prop-001");
    await openResult();
    expect(screen.queryByTestId("review-draft-kept")).toBeNull();
    await typeAndWaitForSave("typed-over");

    expect((await load("prop-001"))?.body).toBe("MY REAL DRAFT");
    // The typing here is not saved, so the person is told, and how to get
    // the stored draft back.
    expect(screen.getByTestId("review-draft-kept").textContent).toMatch(
      /saved draft.*not being saved.*reopen/is,
    );
  });

  it.each([
    ["Accept"],
    ["Discard"],
  ])("223: %s after a read that failed once keeps the draft it never showed", async (button) => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-001",
      body: "MY REAL DRAFT",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    const load = transport.drafts.load.bind(transport.drafts);
    vi.spyOn(transport.drafts, "load")
      .mockRejectedValueOnce(new DOMException("busy", "UnknownError"))
      .mockImplementation(load);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    renderAt("prop-001");
    await waitFor(() => expect(screen.getByRole("button", { name: button })).toBeEnabled(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByRole("button", { name: button }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument(), {
      timeout: 5000,
    });

    expect((await load("prop-001"))?.body).toBe("MY REAL DRAFT");
  });

  it("223: the kept-draft notice says what Accept and Discard do with it", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-001",
      body: "MY REAL DRAFT",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    const load = transport.drafts.load.bind(transport.drafts);
    vi.spyOn(transport.drafts, "load")
      .mockRejectedValueOnce(new DOMException("busy", "UnknownError"))
      .mockImplementation(load);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    renderAt("prop-001");
    await openResult();

    await typeAndWaitForSave("typed-over");

    expect(screen.getByTestId("review-draft-kept").textContent).toMatch(
      /Accept or Discard.*keeps the saved draft/is,
    );
  });

  it("saves the draft once a later read finds none stored", async () => {
    await unlockForTest();
    const load = transport.drafts.load.bind(transport.drafts);
    vi.spyOn(transport.drafts, "load")
      .mockRejectedValueOnce(new DOMException("busy", "UnknownError"))
      .mockImplementation(load);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    renderAt("prop-001");
    await openResult();
    await typeAndWaitForSave("kept-now");

    expect((await load("prop-001"))?.body).toContain("kept-now");
    expect(screen.queryByTestId("review-draft-kept")).toBeNull();
  });

  it("still leaves for the queue after an accept when the working copy cannot be deleted", async () => {
    await unlockForTest();
    vi.spyOn(transport.drafts, "load").mockRejectedValue(
      new DOMException("denied", "UnknownError"),
    );
    vi.spyOn(transport.drafts, "delete").mockRejectedValue(
      new DOMException("denied", "UnknownError"),
    );
    vi.spyOn(console, "warn").mockImplementation(() => {});

    renderAt("prop-001");
    await waitFor(() => expect(screen.getByRole("button", { name: /^Accept$/ })).toBeEnabled(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));

    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument(), {
      timeout: 5000,
    });
  });
});

describe("ReviewEditorPanel — accepting an edit", () => {
  it("a proposal from a bridge kept on an old key says so, with no Accept", async () => {
    await unlockForTest();
    const rows = await transport.proposals.list("pending");
    vi.spyOn(transport.proposals, "list").mockResolvedValue(
      rows.map((p) => (p.proposal_id === "prop-001" ? { ...p, kept_behind: true as const } : p)),
    );
    renderAt("prop-001");
    await waitFor(() => expect(screen.getByTestId("kept-behind")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.getByRole("button", { name: /^Accept$/ })).toBeDisabled();
  });

  /**
   * An edit shows no frontmatter rail, so its accept must not carry any. On the
   * web the accept replaces the target's frontmatter wholesale, and sending the
   * proposal's (usually empty) map erased the note's tags and status unseen.
   */
  it("sends no frontmatter, leaving the target's untouched", async () => {
    await unlockForTest();
    const acceptSpy = vi.spyOn(transport.proposals, "accept");
    renderAt("prop-001");
    await changesOpen();
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(acceptSpy).toHaveBeenCalled());
    // The body on screen, checked against the head it was shown against.
    expect(acceptSpy.mock.calls[0]?.[1]).toEqual({
      body: "Proposed addition: latency simulator",
      base: "snap-note-002-1",
    });
  });

  /** The issue's case: the agent moves the status on with the body. */
  function withChanges(): void {
    const note = store.notes.get("note-002");
    const proposal = store.proposals.get("prop-001");
    if (!note || !proposal) throw new Error("seed changed");
    note.frontmatter = { status: "blocked", updated: "2026-11-23", next: "ship it" };
    proposal.frontmatter_changes = [
      { key: "status", from: "draft", to: "done" },
      { key: "updated", from: "2026-11-23", to: "2026-11-25" },
    ];
  }

  it("shows the agent's frontmatter changes, marking a key the person changed since", async () => {
    withChanges();
    await unlockForTest();
    renderAt("prop-001");
    await waitFor(() => expect(screen.getAllByTestId("frontmatter-change")).toHaveLength(2), {
      timeout: 5000,
    });
    const [status, updated] = screen.getAllByTestId("frontmatter-change");
    expect(status).toHaveTextContent("status:blockedtodone");
    expect(status).toHaveTextContent(/your value is kept/);
    expect(status?.dataset.kept).toBe("true");
    expect(updated).toHaveTextContent("updated:2026-11-23to2026-11-25");
    expect(updated?.dataset.kept).toBeUndefined();
  });

  it("accepting applies the agent's changes with the body, keeping the person's", async () => {
    withChanges();
    await unlockForTest();
    renderAt("prop-001");
    await waitFor(() => expect(screen.getByTestId("frontmatter-changes")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    expect(store.notes.get("note-002")?.frontmatter).toEqual({
      status: "blocked",
      updated: "2026-11-25",
      next: "ship it",
    });
  });
});

describe("ReviewEditorPanel — changes", () => {
  it("an edit proposal opens in Changes, with the editor one click away", async () => {
    await unlockForTest();
    enableNotesOnClient();
    // prop-001 is an edit targeting note-002 (decryptable under the seed key).
    renderAt("prop-001");
    const changes = await changesOpen();
    expect(screen.getByRole("button", { name: /^Changes$/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await waitFor(() => expect(changes).toHaveTextContent("decisions/mock-layer"));
    expect(changes).toHaveTextContent("Proposed addition: latency simulator");

    expect(await openResult()).toBeVisible();
    expect(screen.queryByTestId("suggestion-view")).not.toBeInTheDocument();
  });

  it("reflects an edit made in Result when flipping back to Changes", async () => {
    await unlockForTest();
    renderAt("prop-001");
    const editable = (await openResult()).querySelector<HTMLElement>("[contenteditable]");
    if (!editable) throw new Error("editor contenteditable not found");
    editable.focus();
    editable.textContent = `${editable.textContent ?? ""} freshly-typed-token`;
    fireEvent.input(editable, { bubbles: true });

    // The typed text shows on an added line.
    fireEvent.click(screen.getByRole("button", { name: /^Changes$/ }));
    const changes = await changesOpen();
    const added = [...changes.querySelectorAll('[data-diff="added"]')];
    expect(added.some((row) => row.textContent?.includes("freshly-typed-token"))).toBe(true);
  });

  it("a proposal that leaves the body as it is says so, with its frontmatter changes", async () => {
    await unlockForTest();
    const proposal = store.proposals.get("prop-001");
    if (!proposal) throw new Error("seed changed");
    proposal.frontmatter_changes = [{ key: "status", from: "accepted", to: "done" }];
    await transport.drafts.save({
      proposalId: "prop-001",
      body: (await transport.notes.readBody("note-002")).body,
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    renderAt("prop-001");
    expect(await changesOpen()).toHaveTextContent(/no changes to the body/i);
    expect(screen.getByTestId("frontmatter-change")).toHaveTextContent("status:");
  });

  it("a new-note proposal opens in Changes, all of it added and its hidden characters marked", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-002",
      body: "Prices\npay \u202E001 dollars",
      frontmatter: {},
      path: "inbox/pri\u200Bces",
      updatedAt: 1,
    });
    renderAt("prop-002"); // new note (target null)
    const changes = await changesOpen();
    const rows = [...changes.querySelectorAll("[data-diff]")];
    expect(rows.map((row) => row.getAttribute("data-diff"))).toEqual(["added", "added"]);
    expect(rows[1]).toHaveTextContent("pay RLO001 dollars");
    // Where it would land, as the reviewer set it.
    expect(changes).toHaveTextContent("inbox/priZWSPces");
    expect(await openResult()).toBeVisible();
  });
});

describe("ReviewEditorPanel — resolve", () => {
  it("discard dismisses the proposal, clears the working copy, returns to queue", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-001",
      body: "draft to discard",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    renderAt("prop-001");
    await changesOpen();

    fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));

    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    const pending = await transport.proposals.list("pending");
    expect(pending.some((p) => p.proposal_id === "prop-001")).toBe(false);
    expect(await transport.drafts.load("prop-001")).toBeNull();
  });

  it("244: a discard that leaves a note an earlier accept made names it in the queue", async () => {
    await unlockForTest();
    vi.spyOn(transport.proposals, "dismiss").mockResolvedValue({
      noteId: "note-left",
      path: "inbox/left behind",
    });
    renderAt("prop-002");
    await reviewOpen();

    fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));

    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    expect(takeCarried().map((c) => c.message)).toEqual([
      "Discarded.",
      expect.stringMatching(/still in your notes, at inbox\/left behind/),
    ]);
  });

  it("discarding right after an edit does not resurrect the draft (save/resolve race)", async () => {
    await unlockForTest();
    renderAt("prop-001");
    await openResult();

    // Arm the debounced draft save without letting it fire, then discard
    // inside the debounce window. The cleared timer + resolving guard must keep
    // the draft deleted; the bug was onCleanup re-persisting after the delete.
    const editable = screen
      .getByTestId("review-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]");
    if (!editable) throw new Error("editor contenteditable not found");
    editable.focus();
    editable.textContent = `${editable.textContent ?? ""} edited-in-race`;
    fireEvent.input(editable, { bubbles: true });

    fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    // Wait past the 1s debounce to prove no queued/flushed save lands afterwards.
    await new Promise((r) => setTimeout(r, 1200));
    expect(await transport.drafts.load("prop-001")).toBeNull();
  });

  it("accept materialises the proposal, clears the working copy, returns to queue", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-001",
      body: "# Reviewed\n\nedited before accept",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    renderAt("prop-001");
    await changesOpen();

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));

    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    const pending = await transport.proposals.list("pending");
    expect(pending.some((p) => p.proposal_id === "prop-001")).toBe(false);
    expect(await transport.drafts.load("prop-001")).toBeNull();
    // The note holds what the reviewer accepted, not what the agent proposed.
    expect((await transport.notes.readBody("note-002")).body).toBe(
      "# Reviewed\n\nedited before accept",
    );
  });

  // A new note is accepted with exactly the text it was shown with, hidden
  // characters and all, from Changes; from Result, with what was typed there.
  it.each([
    { view: "Changes", typed: null },
    { view: "Result", typed: "TYPED-MARKER" },
  ])("a new note accepted from $view sends the body it showed", async ({ typed }) => {
    await unlockForTest();
    const body = "Prices\npay \u202E001 dollars\u200B";
    await transport.drafts.save({
      proposalId: "prop-002",
      body,
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    const accept = vi.spyOn(transport.proposals, "accept");
    renderAt("prop-002");
    if (typed) {
      await openResult();
      await typeInEditor(typed);
    } else await changesOpen();

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    const sent = accept.mock.calls[0]?.[1]?.body;
    // Through the editor, the hidden characters survive with what was typed.
    if (typed) {
      expect(sent).toContain("pay \u202E001 dollars\u200B");
      expect(sent).toContain(typed);
    } else expect(sent).toBe(body);
  });

  /** Types `marker` at the end of the open editor's text. */
  async function typeInEditor(marker: string): Promise<void> {
    const editable = screen
      .getByTestId("review-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]");
    if (!editable) throw new Error("editor contenteditable not found");
    editable.focus();
    editable.textContent = `${editable.textContent ?? ""} ${marker}`;
    fireEvent.input(editable, { bubbles: true });
    await waitFor(() => expect(editable.textContent).toContain(marker));
  }

  /** Keeps both versions a merge marked and deletes the marker lines. */
  async function settleMarks(): Promise<void> {
    const editable = screen
      .getByTestId("review-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]");
    if (!editable) throw new Error("editor contenteditable not found");
    editable.textContent = [ALONGSIDE_START, CLASH_START, CLASH_AGENT, CLASH_END].reduce(
      (text, marker) => text.replaceAll(marker.replaceAll("*", ""), ""),
      editable.textContent ?? "",
    );
    fireEvent.input(editable, { bubbles: true });
    await waitFor(() => expect(screen.getByRole("button", { name: /^Accept$/ })).toBeEnabled());
  }

  it("accept commits text typed into the editor, not the proposal's", async () => {
    await unlockForTest();
    renderAt("prop-001");
    await openResult();
    await typeInEditor("TYPED-MARKER");

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));

    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    expect((await transport.notes.readBody("note-002")).body).toContain("TYPED-MARKER");
    // The queue it leaves for offers Undo, as an accept there does.
    expect(takeCarried()).toEqual([
      expect.objectContaining({ kind: "resolved", message: "Accepted.", proposalId: "prop-001" }),
    ]);
  });

  /** Writes `body` as note-001's new head, as a save elsewhere would. */
  async function saveNote001(body: string): Promise<void> {
    const head = await transport.notes.readBody("note-001");
    await transport.notes.patchBody("note-001", {
      body,
      opCount: head.opCount + 1,
      previousSnapshotId: head.snapshotId,
    });
  }

  // prop-003 was written against an older version of note-001. However it is
  // opened, the review starts from both versions merged, so an accept never
  // replaces what the note gained after the agent read it.
  it.each([
    { name: "untouched", agentReadKept: true, typed: null },
    // Marked: not accepted until the markers are gone.
    { name: "untouched, the agent's read gone", agentReadKept: false, typed: null, marked: true },
    { name: "typed in", agentReadKept: true, typed: "MERGED-MARKER" },
    {
      name: "typed in, left and reopened",
      agentReadKept: true,
      typed: "MERGED-MARKER",
      reopened: true,
    },
    {
      name: "changed again while open",
      agentReadKept: true,
      typed: "MERGED-MARKER",
      changedWhileOpen: true,
    },
  ])("a proposal written against an older version keeps the note's later words ($name)", async ({
    agentReadKept,
    typed,
    reopened = false,
    changedWhileOpen = false,
    marked = false,
  }) => {
    await unlockForTest();
    const agentRead = (await transport.notes.readBody("note-001")).snapshotId;
    const p = store.proposals.get("prop-003");
    if (!p) throw new Error("seed proposal prop-003 is missing");
    if (agentReadKept) store.proposals.set("prop-003", { ...p, base_snapshot_id: agentRead });
    await saveNote001("First capture body\n\nadded later by the person");
    const first = renderAt("prop-003");
    await reviewOpen();
    // Markers are deleted in the editor, so a marked merge opens in Result.
    expect(screen.getByRole("button", { name: marked ? /^Result$/ : /^Changes$/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByTestId("review-merged")).toHaveTextContent(
      agentReadKept ? /Both versions are merged/ : /could not be opened/,
    );
    if (typed) {
      await openResult();
      await typeInEditor(typed);
    }
    if (reopened) {
      // The draft keeps the version it was merged on, so it is not merged twice.
      first.unmount();
      await waitFor(async () =>
        expect((await transport.drafts.load("prop-003"))?.body).toContain(typed),
      );
      renderAt("prop-003");
      await changesOpen();
      expect(screen.queryByTestId("review-merged")).toBeNull();
    }

    // Saved elsewhere while the review was open: the accept is refused and the
    // text here is merged onto the newer note, to check again.
    const newer = `${(await transport.notes.readBody("note-001")).body}\n\ntyped in another tab`;
    if (changedWhileOpen) await saveNote001(newer);
    if (marked) {
      expect(screen.getByRole("button", { name: /^Accept$/ })).toBeDisabled();
      expect(screen.getByText(/Resolve the marked parts before you accept/)).toBeInTheDocument();
      await settleMarks();
      // Settled: the notice no longer says a part is marked.
      expect(screen.getByTestId("review-merged")).not.toHaveTextContent(/marked/);
    }
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    if (changedWhileOpen) {
      expect(await screen.findByText(/changed again while you were reviewing/)).toBeTruthy();
      expect((await transport.notes.readBody("note-001")).body).toBe(newer);
      fireEvent.click(await screen.findByRole("button", { name: /^Accept$/ }));
    }

    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    const after = (await transport.notes.readBody("note-001")).body;
    expect(after.split("added later by the person")).toHaveLength(2);
    expect(after).toContain("Proposed paragraph rewrite");
    if (typed) expect(after).toContain(typed);
    if (changedWhileOpen) expect(after).toContain("typed in another tab");
  });
});

describe("ReviewEditorPanel — frontmatter rail and destination", () => {
  it("Edit opens the properties rail", async () => {
    await unlockForTest();
    renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    await waitFor(() => expect(screen.getByTestId("properties-list")).toBeInTheDocument());
  });

  /* ── destination ──────────────────────────────────────────────────────────
   *
   * A proposal did not render where it would land, so the reviewer judged an
   * accept without the one fact that decides it, and could not change it: the
   * moves were accept-where-it-landed or reject and ask the agent again.
   */

  it("shows the proposed destination, and lets the reviewer change it", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "captures/wrong-folder" });

    renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));

    const dest = (await screen.findByTestId("review-field-path")) as HTMLInputElement;
    expect(dest.value).toBe("captures/wrong-folder");
    expect(dest.readOnly).toBe(false);
  });

  // A new note's page did not say what agents could do with the note once
  // accepted. It names the level, as the accept would give it: the rule over
  // where it lands, or the default level, and follows the destination. With
  // no destination the note has no place for the default to reach: the
  // accept keeps it private, whatever the default.
  it.each([
    { path: "decisions/new-note", level: "Shared" },
    { path: "captures/new-note", level: "Private" },
    { path: null, level: "Private" },
  ])("names the level a new note at $path arrives at", async ({ path, level }) => {
    await unlockForTest();
    await transport.folders.settings.set("decisions", "shared", "folder");
    await transport.folders.settings.setDefaultAccess(path === null ? "shared" : "private");
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path });

    renderAt("prop-002");
    await reviewOpen();
    await waitFor(() =>
      expect(screen.getByTestId("review-arrives")).toHaveTextContent(
        `Accepted, it will be ${level}.`,
      ),
    );
  });

  it("accept files the note where the reviewer retargeted it", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "captures/wrong-folder" });

    renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const dest = await screen.findByTestId("review-field-path");
    fireEvent.input(dest, { target: { value: "decisions/right-folder" } });

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    // Retargeting on screen and then filing it where the agent said would make
    // the field a lie.
    expect(created?.path).toBe("decisions/right-folder");
  });

  it("says when the person has a note where it would land, until the destination is free", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    const taken = store.notes.get("note-002")?.path ?? "";
    store.proposals.set("prop-002", { ...p, path: taken });
    enableNotesOnClient();

    renderAtInShell("prop-002");
    await reviewOpen();
    expect(await screen.findByTestId("review-path-taken")).toHaveTextContent(taken);
    const accept = () => screen.getByRole("button", { name: /^Accept$/ });
    expect(accept()).toBeDisabled();
    expect(screen.queryByTestId("review-arrives")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change destination" }));
    const dest = await screen.findByTestId("review-field-path");
    fireEvent.input(dest, { target: { value: "decisions/free" } });
    expect(screen.queryByTestId("review-path-taken")).toBeNull();
    expect(accept()).toBeEnabled();
    fireEvent.input(dest, { target: { value: taken.toUpperCase() } });
    expect(screen.getByTestId("review-path-taken")).toBeInTheDocument();
  });

  it("a changed destination survives a reload through the draft", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "captures/wrong-folder" });

    const first = renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const dest = await screen.findByTestId("review-field-path");
    fireEvent.input(dest, { target: { value: "decisions/right-folder" } });
    // Leaving flushes the pending save, as a reload after the debounce would.
    first.unmount();
    await waitFor(async () =>
      expect((await transport.drafts.load("prop-002"))?.path).toBe("decisions/right-folder"),
    );

    renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const reloaded = (await screen.findByTestId("review-field-path")) as HTMLInputElement;
    expect(reloaded.value).toBe("decisions/right-folder");

    // The restored destination still counts as a retarget on accept.
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    expect(created?.path).toBe("decisions/right-folder");
  });

  it("a blank destination is saved as no path, so a reload shows the proposal's", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "captures/as-proposed" });

    const first = renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const dest = await screen.findByTestId("review-field-path");
    fireEvent.input(dest, { target: { value: "   " } });
    first.unmount();
    await waitFor(async () => expect(await transport.drafts.load("prop-002")).not.toBeNull());
    expect((await transport.drafts.load("prop-002"))?.path).toBeNull();

    renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const reloaded = (await screen.findByTestId("review-field-path")) as HTMLInputElement;
    expect(reloaded.value).toBe("captures/as-proposed");
  });

  it("an untouched accept still files it exactly where the proposal said", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "captures/as-proposed" });

    renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    expect(created?.path).toBe("captures/as-proposed");
  });

  it("189: accepting with a blank destination files it where the agent said", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "captures/as-proposed" });
    const accept = vi.spyOn(transport.proposals, "accept");

    renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const dest = await screen.findByTestId("review-field-path");
    fireEvent.input(dest, { target: { value: "" } });
    // The cleared field says where Accept will file it, not the vault root.
    expect(dest).toHaveAttribute("placeholder", "captures/as-proposed");

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    // A blank field means "use the agent's path", as a reload already shows,
    // so the accept sends no retarget at all, never an empty one.
    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept.mock.calls[0]?.[1]).not.toHaveProperty("path");
    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    expect(created?.path).toBe("captures/as-proposed");
  });

  // The bridge refuses a proposed path with spaces around it, so this cannot
  // reach the queue for real; it only pins that no retarget is sent for it.
  it("189: a destination that differs only by spaces is not a retarget", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: " captures/as-proposed " });
    const accept = vi.spyOn(transport.proposals, "accept");

    renderAtInShell("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept.mock.calls[0]?.[1]).not.toHaveProperty("path");
  });
});

describe("ReviewEditorPanel - the explorer after an accept", () => {
  /**
   * The server does not send a tab the events for its own writes, so nothing
   * but the accepting surface can tell the explorer a note was made. The fake
   * transport echoes every write on the bus; clearing the bus once the explorer
   * has listed stops that echo, as the server would.
   */
  it("a new note accepted in review shows in the explorer in its folder", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "specs/error-handling" });

    const explorer = await createRoot(async (dispose) => {
      onTestFinished(dispose);
      const notes = createNotesStore();
      enableNotesOnClient();
      await vi.waitFor(() => expect(notes.listed()).toBe(true), { timeout: 3000 });
      return notes;
    });
    _resetMockBusForTests();
    expect(explorer.liveNotes().some((n) => n.path === "specs/error-handling")).toBe(false);

    renderAt("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    await vi.waitFor(
      () => expect(explorer.liveNotes().some((n) => n.path === "specs/error-handling")).toBe(true),
      { timeout: 3000 },
    );
  });

  it("a note that landed before the accept failed still shows in the explorer", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "specs/error-handling" });

    const explorer = await createRoot(async (dispose) => {
      onTestFinished(dispose);
      const notes = createNotesStore();
      enableNotesOnClient();
      await vi.waitFor(() => expect(notes.listed()).toBe(true), { timeout: 3000 });
      return notes;
    });
    _resetMockBusForTests();

    // A retry after a lost answer: the accept commits, then a later step fails.
    const accept = transport.proposals.accept.bind(transport.proposals);
    vi.spyOn(transport.proposals, "accept").mockImplementation(async (...args) => {
      await accept(...args);
      throw new Error(
        "Accepted, but your changes could not be saved. Open the note to set them again.",
      );
    });

    renderAt("prop-002");
    await reviewOpen();
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));

    await vi.waitFor(
      () => expect(explorer.liveNotes().some((n) => n.path === "specs/error-handling")).toBe(true),
      { timeout: 3000 },
    );
  });
});
