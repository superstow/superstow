/**
 * Integration test: render ReviewEditorPanel (editor review mode) against
 * the seeded fake engine inside a MemoryRouter. Covers load + ribbon, draft
 * rehydration, and the accept / discard flows (which materialise or dismiss
 * the proposal, clear the working copy, and return to the queue).
 */

import { createMemoryHistory, MemoryRouter, Route, useParams } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { ApiErrorResponse } from "@/lib/api/errors";
import { jsonToBody } from "@/lib/editor/composer-serialise";
import { _resetMockBusForTests } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install, store } from "../../../support/fake-engine";
import { chooseOption } from "../../../support/select";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi, renderWithUi } from "../../../support/workspace-ui";

function PanelAtParam(): JSX.Element {
  const params = useParams<{ id: string }>();
  return <ReviewEditorPanel proposalId={params.id} />;
}

function renderAt(proposalId: string) {
  const history = createMemoryHistory();
  history.set({ value: `/reviewing/edit/${proposalId}` });
  return render(() => (
    <MemoryRouter history={history}>
      <Route
        path="/reviewing"
        component={(): JSX.Element => <div data-testid="queue-sentinel">QUEUE</div>}
      />
      <Route path="/reviewing/edit/:id" component={PanelAtParam} />
    </MemoryRouter>
  ));
}

/** Like renderAt, but inside a WorkspaceUiProvider so the shell-drawer rail renders. */
function renderAtInShell(proposalId: string) {
  const ui = createWorkspaceUi();
  const history = createMemoryHistory();
  history.set({ value: `/reviewing/edit/${proposalId}` });
  const utils = renderWithUi(ui, () => (
    <MemoryRouter history={history}>
      <Route
        path="/reviewing"
        component={(): JSX.Element => <div data-testid="queue-sentinel">QUEUE</div>}
      />
      <Route path="/reviewing/edit/:id" component={PanelAtParam} />
    </MemoryRouter>
  ));
  return { ui, ...utils };
}

function renderMerge(proposalId: string, mergeInto: string) {
  const history = createMemoryHistory();
  history.set({ value: `/reviewing/edit/${proposalId}` });
  return render(() => (
    <MemoryRouter history={history}>
      <Route
        path="/reviewing"
        component={(): JSX.Element => <div data-testid="queue-sentinel">QUEUE</div>}
      />
      <Route
        path="/reviewing/edit/:id"
        component={(): JSX.Element => (
          <ReviewEditorPanel proposalId={proposalId} mergeInto={mergeInto} />
        )}
      />
    </MemoryRouter>
  ));
}

beforeEach(() => {
  sessionStore.signOut();
  lockForTest();
  // Fresh in-memory draft backend per test (jsdom has no IndexedDB).
  _resetMockBusForTests();
  install();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  vi.restoreAllMocks();
});

describe("ReviewEditorPanel — load + ribbon", () => {
  it("loads the proposal into the editor with queue position and actions", async () => {
    await unlockForTest();
    renderAt("prop-001");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.getByText(/of 3/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Back to queue/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Accept$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Discard$/ })).toBeInTheDocument();
  });

  it("rehydrates the editor from an existing working copy", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-001",
      body: "REHYDRATED DRAFT BODY",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    renderAt("prop-001");
    await waitFor(
      () =>
        expect(screen.getByTestId("review-editor-surface").textContent).toContain(
          "REHYDRATED DRAFT BODY",
        ),
      { timeout: 5000 },
    );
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
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    // The draft seeds the working copy's frontmatter.
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    await waitFor(() =>
      expect((screen.getByTestId("field-source") as HTMLInputElement).value).toBe(
        "https://example.test",
      ),
    );

    const updateSpy = vi.spyOn(transport.notes, "updateMetadata");
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    // The accept carries the rail's frontmatter to the desktop command, which
    // applies it to the new note — no client-side updateMetadata follow-up.
    // Before this worked, the reviewer's working-copy edits were dropped and
    // the note silently took the proposal row's frontmatter instead.
    expect(updateSpy).not.toHaveBeenCalled();
    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    expect(created?.type).toBe("reference");
    expect(created?.frontmatter).toEqual({ source: "https://example.test" });
  });
});

describe("ReviewEditorPanel — suggestion marks", () => {
  it("an edit proposal defaults to Changes with suggestion marks and toggles to Result", async () => {
    await unlockForTest();
    // prop-001 is an edit targeting note-002 (decryptable under the seed key).
    renderAt("prop-001");
    await waitFor(() => expect(screen.getByTestId("suggestion-view")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.getByRole("button", { name: /^Changes$/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Result$/ })).toBeInTheDocument();
    // The proposed body differs from the target, so at least one mark renders.
    expect(screen.getByTestId("suggestion-view").querySelector("[data-diff]")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /^Result$/ }));
    expect(screen.queryByTestId("suggestion-view")).not.toBeInTheDocument();
    expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument();
  });

  it("reflects an edit made in Result when flipping back to Changes", async () => {
    await unlockForTest();
    renderAt("prop-001");
    await waitFor(() => expect(screen.getByTestId("suggestion-view")).toBeInTheDocument(), {
      timeout: 5000,
    });
    // Edit in Result, then return to Changes and confirm the new text is marked.
    fireEvent.click(screen.getByRole("button", { name: /^Result$/ }));
    const editable = screen
      .getByTestId("review-editor-surface")
      .querySelector<HTMLElement>("[contenteditable]");
    if (!editable) throw new Error("editor contenteditable not found");
    editable.focus();
    editable.textContent = `${editable.textContent ?? ""} freshly-typed-token`;
    fireEvent.input(editable, { bubbles: true });

    fireEvent.click(screen.getByRole("button", { name: /^Changes$/ }));
    await waitFor(() =>
      expect(screen.getByTestId("suggestion-view").textContent).toContain("freshly-typed-token"),
    );
    // The typed text shows as an addition mark (one of possibly several).
    const added = [
      ...screen.getByTestId("suggestion-view").querySelectorAll('[data-diff="added"]'),
    ];
    expect(added.some((el) => el.textContent?.includes("freshly-typed-token"))).toBe(true);
  });

  it("merge mode folds the proposal into the existing note and writes an edit on accept", async () => {
    await unlockForTest();
    const patchSpy = vi.spyOn(transport.notes, "patchBody");
    const dismissSpy = vi.spyOn(transport.proposals, "dismiss");
    // Merge prop-001 (decryptable) into note-003 (decryptable under the seed key).
    renderMerge("prop-001", "note-003");

    await waitFor(() => expect(screen.getByText(/Merging into note-003/)).toBeInTheDocument(), {
      timeout: 5000,
    });
    // The folded-in proposal content shows as an addition in the default Changes view.
    expect(screen.getByTestId("suggestion-view").textContent).toContain(
      "Proposed addition: latency simulator",
    );

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    // Accept wrote an edit to the existing note (not a new note) and dismissed
    // the merged proposal.
    expect(patchSpy.mock.calls[0]?.[0]).toBe("note-003");
    expect(dismissSpy).toHaveBeenCalledWith("prop-001");
  });

  it("merge mode ignores a plain-edit working copy (namespaced key)", async () => {
    await unlockForTest();
    // A plain-edit draft for prop-001 must NOT seed the merge (which would
    // overwrite the existing note with just the draft).
    await transport.drafts.save({
      proposalId: "prop-001",
      body: "PLAIN-EDIT-DRAFT-SENTINEL",
      frontmatter: {},
      path: null,
      updatedAt: 1,
    });
    renderMerge("prop-001", "note-003");
    await waitFor(() => expect(screen.getByTestId("suggestion-view")).toBeInTheDocument(), {
      timeout: 5000,
    });
    // The fold (existing + proposal) is seeded, not the plain draft.
    const text = screen.getByTestId("suggestion-view").textContent ?? "";
    expect(text).toContain("Proposed addition: latency simulator");
    expect(text).not.toContain("PLAIN-EDIT-DRAFT-SENTINEL");
  });

  it("merge commits the note edit even if dismissing the proposal fails", async () => {
    await unlockForTest();
    const patchSpy = vi.spyOn(transport.notes, "patchBody");
    vi.spyOn(transport.proposals, "dismiss").mockRejectedValue(
      new ApiErrorResponse(500, { code: "server_error", message: "boom" }),
    );
    renderMerge("prop-001", "note-003");
    await waitFor(() => expect(screen.getByText(/Merging into note-003/)).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    // The patch (the real merge) committed and we navigated away — a dismiss
    // failure must not strand the user on a screen whose retry re-folds.
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    expect(patchSpy.mock.calls[0]?.[0]).toBe("note-003");
  });

  it("a new-note proposal has no Changes/Result toggle", async () => {
    await unlockForTest();
    renderAt("prop-002"); // new note (target null)
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.queryByRole("button", { name: /^Changes$/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId("suggestion-view")).not.toBeInTheDocument();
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
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    fireEvent.click(screen.getByRole("button", { name: /^Discard$/ }));

    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    const pending = await transport.proposals.list("pending");
    expect(pending.some((p) => p.proposal_id === "prop-001")).toBe(false);
    expect(await transport.drafts.load("prop-001")).toBeNull();
  });

  it("discarding right after an edit does not resurrect the draft (save/resolve race)", async () => {
    await unlockForTest();
    renderAt("prop-001");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    // prop-001 defaults to the Changes view (read-only); switch to Result so the
    // editor is the live surface before typing.
    fireEvent.click(screen.getByRole("button", { name: /^Result$/ }));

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
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));

    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    const pending = await transport.proposals.list("pending");
    expect(pending.some((p) => p.proposal_id === "prop-001")).toBe(false);
    expect(await transport.drafts.load("prop-001")).toBeNull();
  });
});

describe("ReviewEditorPanel — schema actions", () => {
  it("Auto-normalise shelves a soft issue and clears the chip", async () => {
    await unlockForTest();
    // prop-002 is type reference; inject a draft with an unknown field (soft).
    await transport.drafts.save({
      proposalId: "prop-002",
      body: "draft body",
      frontmatter: { foo: "bar" },
      path: null,
      updatedAt: 1,
    });
    renderAt("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.getByTestId("schema-issues")).toHaveTextContent("schema issues (1)");

    fireEvent.click(screen.getByTestId("auto-normalise"));

    // The unknown field is shelved under _legacy → schema is clean → chip gone.
    await waitFor(() => expect(screen.queryByTestId("schema-issues")).not.toBeInTheDocument());
    expect(screen.queryByTestId("auto-normalise")).not.toBeInTheDocument();
  });

  it("Edit opens the frontmatter rail with the schema fields", async () => {
    await unlockForTest();
    renderAtInShell("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    // Clean reference proposal → no chip, but Edit is always available.
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    // reference declares a `source` field; the rail renders its control.
    await waitFor(() => expect(screen.getByTestId("field-source")).toBeInTheDocument());
  });

  /* ── remediation for a hard violation ──────────────────────────────────────
   *
   * A proposal can arrive carrying a type no schema knows. That is a hard
   * violation whose ONLY repair is changing the type -- and an unknown type
   * also means no schema fields, so the rail had nothing in it but a locked
   * type box. Accept-anyway or discard were the only moves available.
   *
   * The example used to be `composer`, which is a registered system type now
   * that agents can propose one. `blueprint` is nobody's type and cannot drift
   * into being one.
   */

  it("offers the type as the repair when the proposal's type is unknown", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, type: "blueprint" });

    renderAtInShell("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByTestId("edit-frontmatter"));

    // The type row is a control, not a locked box, and it carries the issue.
    const trigger = (await screen.findByTestId("review-field-type")) as HTMLButtonElement;
    expect(trigger.disabled).toBe(false);
    expect(trigger).toHaveTextContent("blueprint");
    await waitFor(() => expect(screen.getByTestId("review-field-issue-type")).toBeInTheDocument());
  });

  it("retyping clears the hard verdict and reveals the new type's fields", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, type: "blueprint", frontmatter: {} });

    renderAtInShell("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    await screen.findByTestId("review-field-type");
    await chooseOption("review-field-type", "reference");

    // reference declares `source`; its control appears now that a schema exists.
    await waitFor(() => expect(screen.getByTestId("field-source")).toBeInTheDocument());
    // And the unknown-type violation is gone.
    await waitFor(() =>
      expect(screen.queryByTestId("review-field-issue-type")).not.toBeInTheDocument(),
    );
  });

  it("accept commits the reviewer's type, not the proposal's", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, type: "blueprint", frontmatter: {} });

    renderAtInShell("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    await screen.findByTestId("review-field-type");
    await chooseOption("review-field-type", "reference");
    await waitFor(() => expect(screen.getByTestId("field-source")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    // Repairing the type on screen and then committing the broken one would
    // make the rail a lie.
    expect(created?.type).toBe("reference");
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
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByTestId("edit-frontmatter"));

    const dest = (await screen.findByTestId("review-field-path")) as HTMLInputElement;
    expect(dest.value).toBe("captures/wrong-folder");
    expect(dest.readOnly).toBe(false);
  });

  it("accept files the note where the reviewer retargeted it", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "captures/wrong-folder" });

    renderAtInShell("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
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

  it("an untouched accept still files it exactly where the proposal said", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, path: "captures/as-proposed" });

    renderAtInShell("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    expect(created?.path).toBe("captures/as-proposed");
  });

  /* ── composer proposals ───────────────────────────────────────────────────
   *
   * Reusable prompts ARE composers in the domain model, and an agent that
   * finds a good workflow should be able to propose one as what it is rather
   * than as a reference note that lies about its type.
   */

  it("accepts a proposed composer without a schema violation", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", { ...p, type: "composer", frontmatter: {} });

    renderAtInShell("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    // `composer` used to be an unknown type: a hard violation that could never
    // be accepted through the queue.
    expect(screen.getByTestId("review-accept")).not.toHaveAttribute("data-blocked", "hard");

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    expect(created?.type).toBe("composer");
  });

  it("commits a proposed composer as a body its own surface can open", async () => {
    await unlockForTest();
    const p = store.proposals.get("prop-002");
    if (!p) throw new Error("seed proposal prop-002 is missing");
    store.proposals.set("prop-002", {
      ...p,
      type: "composer",
      frontmatter: {},
      body: "# Review checklist\n\nCheck the tests first.",
    });

    renderAtInShell("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    const notes = await transport.notes.list();
    const created = notes.find((n) => !["note-001", "note-002", "note-003"].includes(n.note_id));
    const snapshot = await transport.notes.readBody(created?.note_id ?? "");
    // The real gate. A composer body is a JSON envelope; storing the agent's
    // markdown verbatim makes a note whose own surface throws on open, so the
    // type would be proposable and the result unusable.
    const parsed = jsonToBody(snapshot?.body ?? "");
    expect(parsed.instructions.textContent).toContain("Review checklist");
    expect(parsed.references).toEqual([]);
  });

  it("shows the accept button as blocked before it is clicked", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-002",
      body: "draft body",
      frontmatter: { tags: "notalist" },
      path: null,
      updatedAt: 1,
    });
    renderAt("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    // The soft-block was invisible until the first click: a hard-flagged
    // proposal showed a primary Accept identical to a clean one.
    await waitFor(() =>
      expect(screen.getByTestId("review-accept")).toHaveAttribute("data-blocked", "hard"),
    );
  });

  it("soft-blocks accept on an unresolved hard issue until a second confirm", async () => {
    await unlockForTest();
    // tags must be a list → a string value is a wrong_type HARD issue.
    await transport.drafts.save({
      proposalId: "prop-002",
      body: "draft body",
      frontmatter: { tags: "notalist" },
      path: null,
      updatedAt: 1,
    });
    renderAt("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    // First Accept: blocked. No navigation; the button re-labels to confirm.
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    expect(screen.getByRole("alert")).toHaveTextContent(/unresolved schema issues/i);
    expect(screen.queryByTestId("queue-sentinel")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Accept anyway/ })).toBeInTheDocument();

    // Second Accept: goes through.
    fireEvent.click(screen.getByRole("button", { name: /Accept anyway/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
  });

  it("re-arms the block when frontmatter changes after a confirm", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-002",
      body: "draft body",
      frontmatter: { tags: "notalist" }, // wrong_type hard
      path: null,
      updatedAt: 1,
    });
    renderAtInShell("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    // Acknowledge once → button becomes "Accept anyway".
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    expect(screen.getByRole("button", { name: /Accept anyway/ })).toBeInTheDocument();

    // Edit a frontmatter field (tags still wrong) → the ack is reset.
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const source = await screen.findByTestId("field-source");
    fireEvent.input(source, { target: { value: "https://x.test" } });
    // The button reverts to "Accept", and clicking it blocks again (still hard).
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    expect(screen.queryByTestId("queue-sentinel")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Accept anyway/ })).toBeInTheDocument();
  });

  it("does not block accept on soft-only issues", async () => {
    await unlockForTest();
    await transport.drafts.save({
      proposalId: "prop-002",
      body: "draft body",
      frontmatter: { foo: "bar" }, // unknown field → soft
      path: null,
      updatedAt: 1,
    });
    renderAt("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByRole("button", { name: /Accept/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
  });
});
