/**
 * The workspace top bar: the wordmark and explorer toggle, the new-note
 * button, the review count and the frontmatter toggle.
 */

import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TopBar } from "@/components/chrome/TopBar";
import { WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import type { NoteMetadata, SamePath } from "@/lib/api/types";
import { takeNewNote } from "@/lib/notes/new-note";
import { _resetNotesStoreForTests, enableNotesOnClient } from "@/lib/notes/store";
import { _resetPendingCountForTests } from "@/lib/proposals/pending-count";
import { WORKSPACE_HOME } from "@/lib/routes";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi } from "../../../support/workspace-ui";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  _resetPendingCountForTests();
  await unlockForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStore.signOut();
  lockForTest();
});

function renderBar(path = "/welcome") {
  const ui = createWorkspaceUi();
  const { history } = renderRouted(
    () => (
      <WorkspaceUiProvider value={ui}>
        <TopBar statusRef={() => {}} />
      </WorkspaceUiProvider>
    ),
    path,
  );
  return { ui, history };
}

describe("TopBar", () => {
  it("links the wordmark to the workspace home, not the public site", () => {
    renderBar();
    expect(screen.getByRole("link", { name: "Superstow home" })).toHaveAttribute(
      "href",
      WORKSPACE_HOME,
    );
  });

  it("shows how many proposals wait, linking to review", async () => {
    const waiting = (await transport.proposals.list("pending")).length;
    expect(waiting).toBeGreaterThan(0);
    renderBar();
    const chip = await screen.findByRole("link", { name: `${waiting} to review` });
    expect(chip).toHaveAttribute("href", "/reviewing");
    expect(chip).not.toHaveAttribute("aria-disabled");
  });

  it("counts a name an agent's note shares with a private one", async () => {
    store.proposals.clear();
    const [note] = await transport.notes.list();
    const at = (note_id: string, same_path: SamePath) => ({
      ...(note as NoteMetadata),
      note_id,
      path: "work/plan",
      same_path,
    });
    vi.spyOn(transport.notes, "list").mockResolvedValue([at("a", "agents"), at("b", "private")]);
    enableNotesOnClient();
    renderBar();
    expect(await screen.findByRole("link", { name: "1 to review" })).toBeInTheDocument();
  });

  it("keeps the count's name when a narrow screen shows only the number", async () => {
    const waiting = (await transport.proposals.list("pending")).length;
    renderBar();
    const chip = await screen.findByRole("link", { name: `${waiting} to review` });
    // On a narrow screen the stylesheet hides the words so the bar fits;
    // jsdom applies no media queries, so hide them here as it would.
    const label = chip.querySelector<HTMLElement>(".topbar-chip__label");
    expect(label).toHaveTextContent("to review");
    if (label) label.style.display = "none";
    expect(chip).toHaveTextContent(String(waiting));
    expect(chip).toHaveAccessibleName(`${waiting} to review`);
  });

  it("keeps the review entry with an empty queue, disabled and saying so", async () => {
    store.proposals.clear();
    renderBar();
    const chip = await screen.findByRole("button", { name: "Nothing to review" });
    expect(chip).toHaveAttribute("aria-disabled", "true");
    expect(chip).toHaveAttribute("title", "The review queue is empty");
    expect(screen.queryByRole("link", { name: /to review/ })).toBeNull();
    // What was reviewed before is still a press away.
    expect(screen.getByRole("link", { name: "Review history" })).toHaveAttribute(
      "href",
      "/reviewing/history",
    );
  });

  it("keeps the empty entry's name when a narrow screen shows only its icon", async () => {
    store.proposals.clear();
    renderBar();
    const chip = await screen.findByRole("button", { name: "Nothing to review" });
    // On a narrow screen the stylesheet hides the words and shows an icon;
    // jsdom applies no media queries, so hide the words here as it would.
    const label = chip.querySelector<HTMLElement>(".topbar-chip__label");
    expect(label).not.toBeNull();
    if (label) label.style.display = "none";
    expect(chip.querySelector('.topbar-chip__icon[aria-hidden="true"]')).not.toBeNull();
    expect(chip).toHaveAccessibleName("Nothing to review");
  });

  it("claims nothing about the queue until the count has loaded", async () => {
    let settle: (rows: never[]) => void = () => {};
    vi.spyOn(transport.proposals, "list").mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    renderBar();
    // The count must start unknown, not 0: a 0 would flash the empty state
    // before the queue has loaded.
    expect(screen.queryByText("Nothing to review")).toBeNull();
    expect(screen.queryByText(/to review$/)).toBeNull();
    settle([]);
    expect(await screen.findByText("Nothing to review")).toBeInTheDocument();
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

  it("offers the properties toggle only on a page that has properties", () => {
    const { ui } = renderBar();
    expect(screen.queryByRole("button", { name: /properties/ })).toBeNull();
    ui.setHasFrontmatter(true);
    fireEvent.click(screen.getByRole("button", { name: "Show properties" }));
    expect(ui.infoOpen()).toBe(true);
  });

  it("makes a new note, opens it and marks it as new", async () => {
    const { history } = renderBar();
    fireEvent.click(screen.getByRole("button", { name: "New note" }));
    await waitFor(() => expect(history.get()).toMatch(/^\/notes\//));
    expect(takeNewNote(history.get().slice("/notes/".length))).toBe(true);
  });
});
