/**
 * The review frontmatter rail: opened through the shell's right drawer, edited
 * as plain YAML, and committed with the accept.
 */

import { createMemoryHistory, MemoryRouter, Route, useParams } from "@solidjs/router";
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { _resetMockBusForTests } from "@/lib/realtime/bus";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { store } from "../../../support/fake-transport/store";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi, layoutParent, renderWithUi } from "../../../support/workspace-ui";

function PanelAtParam(): JSX.Element {
  const params = useParams<{ id: string }>();
  return <ReviewEditorPanel proposalId={params.id} />;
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

/** Seed a new-note proposal carrying frontmatter of its own. */
function seedProposal() {
  store.proposals.set("prop-fm", {
    proposal_id: "prop-fm",
    target_note_id: null,
    pairing_id: "pair-001",
    body: "Proposed note with frontmatter",
    status: "pending",
    created_at: new Date().toISOString(),
    resolved_at: null,
    resolution_reason_ciphertext: null,
    auto_accepted: false,
    path: "inbox/proposed",
    frontmatter: { date: "2026-09-05T23:30:18.021Z" },
  });
}

beforeEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  seed();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  vi.restoreAllMocks();
});

describe("ReviewEditorPanel frontmatter rail", () => {
  it("shows the proposed frontmatter as YAML and closes through the toolbar toggle", async () => {
    await unlockForTest();
    seedProposal();
    const { ui } = renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const area = (await screen.findByTestId("review-frontmatter-yaml")) as HTMLTextAreaElement;
    // Whatever the agent wrote is visible as written, not sanitised away.
    expect(area.value).toContain("2026-09-05T23:30:18.021Z");

    // The rail has no close control of its own; the toggle that opened it closes it.
    expect(screen.queryByRole("button", { name: /collapse/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    await waitFor(() => expect(ui.infoOpen()).toBe(false));
    expect(screen.queryByTestId("review-frontmatter-yaml")).not.toBeInTheDocument();
  });

  it("lays the rail out in the column itself, so the rail fills it", async () => {
    await unlockForTest();
    seedProposal();
    const { drawerMount } = renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const pane = await screen.findByTestId("right-pane");
    expect(drawerMount.contains(pane)).toBe(true);
    expect(layoutParent(pane)).toBe(drawerMount);
  });

  it("accepts the reviewer's edited frontmatter", async () => {
    await unlockForTest();
    seedProposal();
    renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    fireEvent.click(screen.getByTestId("edit-frontmatter"));
    const area = (await screen.findByTestId("review-frontmatter-yaml")) as HTMLTextAreaElement;
    fireEvent.focus(area);
    fireEvent.input(area, { target: { value: "date: 2026-09-06\nstatus: draft\n" } });
    fireEvent.blur(area);

    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());

    const notes = await transport.notes.list();
    const created = notes.find((n) => n.path === "inbox/proposed");
    expect(created?.frontmatter).toEqual({ date: "2026-09-06", status: "draft" });
  });

  it("labels the rail toggle Frontmatter, not Edit, since it only toggles the pane", async () => {
    await unlockForTest();
    seedProposal();
    renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    const toggle = screen.getByTestId("edit-frontmatter");
    expect(toggle).toHaveAccessibleName("Frontmatter");
    expect(toggle).toHaveAttribute("title", expect.stringMatching(/^Show frontmatter \(/));
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();

    fireEvent.click(toggle);
    await screen.findByTestId("review-frontmatter-yaml");
    expect(toggle).toHaveAttribute("title", expect.stringMatching(/^Hide frontmatter \(/));
  });

  it("keeps the name Frontmatter when a narrow screen shows only its icon", async () => {
    await unlockForTest();
    seedProposal();
    renderAtInShell("prop-fm");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });

    const toggle = screen.getByTestId("edit-frontmatter");
    expect(toggle.querySelector('[aria-hidden="true"][class*="i-iconoir-"]')).not.toBeNull();
    // jsdom applies no media queries, so hide the word the way shell.css does
    // below 768px.
    const word = toggle.querySelector<HTMLElement>(".review-fm-toggle__word");
    expect(word).toHaveTextContent("Frontmatter");
    if (word) word.style.display = "none";
    expect(toggle).toHaveAccessibleName("Frontmatter");
  });

  it("an edit proposal has no rail of its own", async () => {
    await unlockForTest();
    renderAtInShell("prop-001");
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    expect(screen.queryByTestId("edit-frontmatter")).not.toBeInTheDocument();
  });
});
