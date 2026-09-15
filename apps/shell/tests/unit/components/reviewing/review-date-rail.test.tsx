/**
 * Regression tests for the review frontmatter rail:
 *  - a malformed date (the reported freeze) renders visibly as text, is
 *    correctable, and the rail opens/closes through the shell's right drawer;
 *  - the paper sheet and rail/drawer integration.
 *
 * The freeze: `FieldControl` used to render `date` fields as native
 * `<input type="date">`. On the desktop webview (WebKitGTK) that control has
 * no picker, rejects typing, and sanitises an invalid stored value to empty —
 * the reviewer couldn't see or fix the value, trapping them in the open rail.
 */

import { createMemoryHistory, MemoryRouter, Route, useParams } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { _resetMockBusForTests } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install } from "../../../support/fake-engine";
import { store } from "../../../support/fake-engine/store";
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

/** Seed a capture proposal whose `date` is an ISO datetime (not YYYY-MM-DD). */
function seedBadDateProposal() {
  store.proposals.set("prop-bad-date", {
    proposal_id: "prop-bad-date",
    target_note_id: null,
    pairing_id: "pair-001",
    body: "Proposed capture with a malformed date",
    status: "pending",
    created_at: new Date().toISOString(),
    resolved_at: null,
    resolution_reason_ciphertext: null,
    auto_accepted: false,
    type: "capture",
    frontmatter: { date: "2026-09-05T23:30:18.021Z" },
  });
}

beforeEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  install();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  vi.restoreAllMocks();
});

describe("ReviewEditorPanel — malformed date rail (freeze regression)", () => {
  it("shows the bad value in a text field, lets the reviewer fix it, and closes", async () => {
    await unlockForTest();
    seedBadDateProposal();
    const { ui } = renderAtInShell("prop-bad-date");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    // The hard wrong_type issue is surfaced.
    expect(screen.getByTestId("schema-issues")).toHaveTextContent(/schema issues/);

    // Open the rail via the Edit affordance (peels the shell drawer).
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const dateInput = (await screen.findByTestId("field-date")) as HTMLInputElement;

    // A plain text field — the invalid stored value is VISIBLE, not sanitised away.
    expect(dateInput.type).toBe("text");
    expect(dateInput.value).toBe("2026-09-05T23:30:18.021Z");

    // Fixing it clears the hard issue and the chip.
    fireEvent.input(dateInput, { target: { value: "2026-09-06" } });
    await waitFor(() => expect(screen.queryByTestId("schema-issues")).not.toBeInTheDocument());

    // The rail closes through the shell drawer (the pane's collapse affordance).
    fireEvent.click(screen.getByRole("button", { name: "Collapse pane" }));
    await waitFor(() => expect(ui.infoOpen()).toBe(false));
    expect(screen.queryByTestId("field-date")).not.toBeInTheDocument();
  });

  it("accepts the corrected frontmatter after the fix", async () => {
    await unlockForTest();
    seedBadDateProposal();
    renderAtInShell("prop-bad-date");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const dateInput = (await screen.findByTestId("field-date")) as HTMLInputElement;
    fireEvent.input(dateInput, { target: { value: "2026-09-06" } });

    // No confirm needed — the hard issue is resolved.
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    const notes = await transport.notes.list();
    const created = notes.find((n) => n.type === "capture" && n.note_id !== "note-001");
    expect(created?.frontmatter.date).toBe("2026-09-06");
  });
});
