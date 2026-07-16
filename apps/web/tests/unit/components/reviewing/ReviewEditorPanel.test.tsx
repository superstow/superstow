/**
 * Integration test: render ReviewEditorPanel (editor review mode) against
 * the seeded mock inside a MemoryRouter. Covers load + ribbon, working-copy
 * rehydration, and the accept / discard flows (which materialise or dismiss
 * the proposal, clear the working copy, and return to the queue).
 */

import { createMemoryHistory, MemoryRouter, Route, useParams } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { install } from "@/lib/api/mock/install";
import { SEED_KDF_PARAMS, SEED_PASSPHRASE } from "@/lib/api/mock/seed";
import { _resetMockBusForTests } from "@/lib/api/mock/ws";
import { deriveContentKey } from "@/lib/crypto";
import {
  loadWorkingCopy,
  saveWorkingCopy,
  setWorkingCopyBackend,
} from "@/lib/reviewing/working-copy";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

const originalFetch = globalThis.fetch;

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

async function setSeedKey() {
  unlockForTest(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
}

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  lockForTest();
  // Fresh in-memory working-copy backend per test (jsdom has no IndexedDB).
  setWorkingCopyBackend(null);
  _resetMockBusForTests();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
  lockForTest();
  setWorkingCopyBackend(null);
  _resetMockBusForTests();
  vi.restoreAllMocks();
});

describe("ReviewEditorPanel — load + ribbon", () => {
  it("loads the proposal into the editor with queue position and actions", async () => {
    await setSeedKey();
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
    await setSeedKey();
    await saveWorkingCopy({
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
    await setSeedKey();
    renderAt("prop-does-not-exist");
    await waitFor(() => expect(screen.getByText(/no longer pending/)).toBeInTheDocument(), {
      timeout: 5000,
    });
  });

  it("rehydrates working-copy frontmatter and materialises it on accept", async () => {
    await setSeedKey();
    // prop-002 is a new-note proposal; seed a draft carrying frontmatter.
    await saveWorkingCopy({
      proposalId: "prop-002",
      body: "draft body",
      frontmatter: { source: "https://example.test" },
      path: null,
      updatedAt: 1,
    });
    const updateSpy = vi.spyOn(api.notes, "updateMetadata");
    renderAt("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    // The new note got the working copy's frontmatter (not {}).
    expect(updateSpy.mock.calls[0]?.[1]).toMatchObject({
      frontmatter: { source: "https://example.test" },
    });
  });
});

describe("ReviewEditorPanel — suggestion marks", () => {
  it("an edit proposal defaults to Changes with suggestion marks and toggles to Result", async () => {
    await setSeedKey();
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
    await setSeedKey();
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
    await setSeedKey();
    const patchSpy = vi.spyOn(transport.notes, "patchBody");
    const dismissSpy = vi.spyOn(api.proposals, "dismiss");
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
    await setSeedKey();
    // A plain-edit draft for prop-001 must NOT seed the merge (which would
    // overwrite the existing note with just the draft).
    await saveWorkingCopy({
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
    await setSeedKey();
    const patchSpy = vi.spyOn(transport.notes, "patchBody");
    vi.spyOn(api.proposals, "dismiss").mockRejectedValue(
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
    await setSeedKey();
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
    await setSeedKey();
    await saveWorkingCopy({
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
    const pending = await api.proposals.list("pending");
    expect(pending.some((p) => p.proposal_id === "prop-001")).toBe(false);
    expect(await loadWorkingCopy("prop-001")).toBeNull();
  });

  it("discarding right after an edit does not resurrect the draft (save/resolve race)", async () => {
    await setSeedKey();
    renderAt("prop-001");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    // prop-001 defaults to the Changes view (read-only); switch to Result so the
    // editor is the live surface before typing.
    fireEvent.click(screen.getByRole("button", { name: /^Result$/ }));

    // Arm the debounced working-copy save without letting it fire, then discard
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
    expect(await loadWorkingCopy("prop-001")).toBeNull();
  });

  it("accept materialises the proposal, clears the working copy, returns to queue", async () => {
    await setSeedKey();
    await saveWorkingCopy({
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
    const pending = await api.proposals.list("pending");
    expect(pending.some((p) => p.proposal_id === "prop-001")).toBe(false);
    expect(await loadWorkingCopy("prop-001")).toBeNull();
  });
});

describe("ReviewEditorPanel — schema actions", () => {
  it("Auto-normalise shelves a soft issue and clears the chip", async () => {
    await setSeedKey();
    // prop-002 is type reference; inject a draft with an unknown field (soft).
    await saveWorkingCopy({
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
    await setSeedKey();
    renderAt("prop-002");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    // Clean reference proposal → no chip, but Edit is always available.
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    // reference declares a `source` field; the rail renders its control.
    await waitFor(() => expect(screen.getByTestId("field-source")).toBeInTheDocument());
  });

  it("soft-blocks accept on an unresolved hard issue until a second confirm", async () => {
    await setSeedKey();
    // tags must be a list → a string value is a wrong_type HARD issue.
    await saveWorkingCopy({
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
    await setSeedKey();
    await saveWorkingCopy({
      proposalId: "prop-002",
      body: "draft body",
      frontmatter: { tags: "notalist" }, // wrong_type hard
      path: null,
      updatedAt: 1,
    });
    renderAt("prop-002");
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
    await setSeedKey();
    await saveWorkingCopy({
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
