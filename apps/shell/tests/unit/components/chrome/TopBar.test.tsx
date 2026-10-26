/**
 * The workspace top bar: the wordmark and explorer toggle, the new-note
 * button, the review count and the frontmatter toggle.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TopBar } from "@/components/chrome/TopBar";
import { WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { takeNewNote } from "@/lib/notes/new-note";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { _resetPendingCountForTests } from "@/lib/proposals/pending-count";
import { WORKSPACE_HOME } from "@/lib/routes";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install } from "../../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi } from "../../../support/workspace-ui";

beforeEach(async () => {
  sessionStore.signOut();
  install();
  _resetNotesStoreForTests();
  _resetPendingCountForTests();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

function renderBar(path = "/welcome") {
  const ui = createWorkspaceUi();
  const history = createMemoryHistory();
  history.set({ value: path });
  render(() => (
    <MemoryRouter history={history}>
      <Route
        path="*"
        component={() => (
          <WorkspaceUiProvider value={ui}>
            <TopBar statusRef={() => {}} />
          </WorkspaceUiProvider>
        )}
      />
    </MemoryRouter>
  ));
  return { ui, history };
}

describe("TopBar", () => {
  it("links the wordmark to the workspace home, not the public site", () => {
    renderBar();
    expect(screen.getByRole("link", { name: "Remstow home" })).toHaveAttribute(
      "href",
      WORKSPACE_HOME,
    );
  });

  it("shows how many proposals wait, linking to review", async () => {
    const waiting = (await transport.proposals.list("pending")).length;
    expect(waiting).toBeGreaterThan(0);
    renderBar();
    const chip = await screen.findByRole(
      "link",
      { name: `${waiting} to review` },
      { timeout: 3000 },
    );
    expect(chip).toHaveAttribute("href", "/reviewing");
  });

  it("toggles the explorer and says which way it will go", () => {
    const { ui } = renderBar();
    const toggle = screen.getByRole("button", { name: "Show explorer" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(ui.collapsed()).toBe(false);
    expect(screen.getByRole("button", { name: "Hide explorer" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("offers the frontmatter toggle only on a page that has frontmatter", () => {
    const { ui } = renderBar();
    expect(screen.queryByRole("button", { name: /frontmatter/ })).toBeNull();
    ui.setHasFrontmatter(true);
    fireEvent.click(screen.getByRole("button", { name: "Show frontmatter" }));
    expect(ui.infoOpen()).toBe(true);
  });

  it("makes a new note, opens it and marks it as new", async () => {
    const { history } = renderBar();
    fireEvent.click(screen.getByRole("button", { name: "New note" }));
    await waitFor(() => expect(history.get()).toMatch(/^\/notes\//));
    expect(takeNewNote(history.get().slice("/notes/".length))).toBe(true);
  });
});
