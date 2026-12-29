/**
 * The command palette: Mod+K or the top bar's box opens it; typing filters
 * commands and searches notes in one list; the keyboard does everything; a
 * folder search narrows to that folder.
 */

import { cleanup, fireEvent, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar } from "@/components/chrome/Sidebar";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { _resetPendingCountForTests } from "@/lib/proposals/pending-count";
import { endSession, sessionStore } from "@/lib/session";
import { applyExpandedFolders } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  _resetPendingCountForTests();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  vi.restoreAllMocks();
});

function renderShell(path = "/welcome", withExplorer = false) {
  return renderRouted(
    () => (
      <WorkspaceShell sidebar={withExplorer ? <Sidebar /> : undefined}>
        <button type="button">PAGE BUTTON</button>
      </WorkspaceShell>
    ),
    path,
  ).history;
}

const field = () => screen.getByRole("combobox");
const openWithKeys = () => fireEvent.keyDown(document, { key: "k", ctrlKey: true });

describe("CommandPalette", () => {
  it("opens on Mod+K, closes on Escape and puts focus back", async () => {
    renderShell();
    const page = screen.getByRole("button", { name: "PAGE BUTTON" });
    page.focus();
    openWithKeys();
    expect(screen.getByRole("dialog", { name: "Command palette" })).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(field()));

    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
    expect(document.activeElement).toBe(page);
  });

  it("opens from the top bar's box too", () => {
    renderShell();
    fireEvent.click(screen.getByRole("button", { name: "Search or run a command" }));
    expect(screen.getByRole("dialog", { name: "Command palette" })).toBeInTheDocument();
  });

  it("filters the commands as you type and runs one with Enter", async () => {
    const history = renderShell();
    openWithKeys();
    fireEvent.input(field(), { target: { value: "review" } });
    expect(screen.getByRole("option", { name: /Go to review$/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByRole("option", { name: /Settings/ })).toBeNull();
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(history.get()).toBe("/reviewing"));
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
  });

  it("goes to what has been reviewed", async () => {
    const history = renderShell();
    openWithKeys();
    fireEvent.input(field(), { target: { value: "review" } });
    fireEvent.click(screen.getByRole("option", { name: /Go to reviewed proposals/ }));
    await waitFor(() => expect(history.get()).toBe("/reviewing/history"));
  });

  it("shows the open note's history", async () => {
    const history = renderShell("/notes/note-002");
    openWithKeys();
    fireEvent.input(field(), { target: { value: "history" } });
    fireEvent.click(await screen.findByRole("option", { name: /Show history/ }));
    await waitFor(() => expect(history.get()).toBe("/notes/note-002?history=1"));
  });

  it("points the field at the highlighted option as it moves", () => {
    renderShell();
    openWithKeys();
    const first = field().getAttribute("aria-activedescendant");
    fireEvent.keyDown(field(), { key: "ArrowDown" });
    const second = field().getAttribute("aria-activedescendant");
    expect(second).not.toBe(first);
    expect(document.getElementById(second ?? "")).toHaveAttribute("aria-selected", "true");
  });

  it("finds notes and opens the one chosen", async () => {
    const history = renderShell();
    openWithKeys();
    fireEvent.input(field(), { target: { value: "mock" } });
    const note = await screen.findByRole("option", { name: /mock-layer/ });
    fireEvent.click(note);
    await waitFor(() => expect(history.get()).toBe("/notes/note-002"));
  });

  it("says so when some notes could not be searched", async () => {
    const search = vi.spyOn(transport.notes, "search").mockResolvedValue({
      notes: [],
      complete: false,
    });
    renderShell();
    openWithKeys();
    fireEvent.input(field(), { target: { value: "quince" } });
    await screen.findByText(/Some notes could not be searched just now/);
    expect(screen.queryByText("Nothing matches.")).toBeNull();

    search.mockResolvedValue({ notes: [], complete: true });
    fireEvent.input(field(), { target: { value: "quinces" } });
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(/Some notes could not be searched/)).toBeNull());
  });

  it("puts a note first when its name answers better than any command", async () => {
    const seeded = store.notes.get("note-001");
    if (!seeded) throw new Error("seed changed");
    store.notes.set("note-notes", { ...seeded, note_id: "note-notes", path: "notes" });
    const history = renderShell();
    openWithKeys();
    // "Import or export notes" only mentions the word; the note is named it.
    fireEvent.input(field(), { target: { value: "notes" } });
    await screen.findByRole("option", { name: /^notes/ });
    fireEvent.keyDown(field(), { key: "Enter" });
    await waitFor(() => expect(history.get()).toBe("/notes/note-notes"));
  });

  it.each([
    ["says so while the workspace is open, as the top bar does", false],
    ["says nothing once the workspace has gone (a lock, a sign-out)", true],
  ])("when a new note cannot be made, %s", async (_, leave) => {
    let fail: (err: Error) => void = () => {};
    vi.spyOn(transport.notes, "createNote").mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    const history = renderShell();
    openWithKeys();
    fireEvent.click(screen.getByRole("option", { name: /New note/ }));
    // The palette has closed; the note is still being made.
    expect(screen.queryByRole("dialog", { name: "Command palette" })).toBeNull();
    if (leave) {
      endSession();
      cleanup();
    }

    fail(new Error("offline"));
    await new Promise((settled) => setTimeout(settled, 0));

    if (leave) {
      expect(screen.queryByText("Couldn't create note.")).toBeNull();
    } else {
      expect(await screen.findByText("Couldn't create note.")).toBeInTheDocument();
      expect(history.get()).toBe("/welcome");
    }
  });

  it("keeps Tab in the field: it is the dialog's only stop", () => {
    renderShell();
    openWithKeys();
    const tab = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    field().dispatchEvent(tab);
    expect(tab.defaultPrevented).toBe(true);
  });

  it("moves the open note through the explorer's picker", async () => {
    renderShell("/notes/note-002", true);
    const explorer = screen.getByRole("complementary", { name: "Note explorer", hidden: true });
    await within(explorer).findByText("mock-layer");
    openWithKeys();
    fireEvent.input(field(), { target: { value: "move" } });
    fireEvent.click(await screen.findByRole("option", { name: /Move this note to/ }));
    expect(await screen.findByRole("dialog", { name: "Move mock-layer to…" })).toBeInTheDocument();
  });

  it("searches one folder from the explorer, and widens again with Backspace", async () => {
    applyExpandedFolders(new Set(["captures", "decisions", "projects"]));
    renderShell("/welcome", true);
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument());
    fireEvent.contextMenu(screen.getByText("captures"), { clientX: 50, clientY: 50 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Search in folder" }));

    expect(field()).toHaveAccessibleName("Search notes in captures");
    // Narrowed to notes: no commands while scoped.
    expect(screen.queryByRole("option", { name: /Settings/ })).toBeNull();

    fireEvent.keyDown(field(), { key: "Backspace" });
    expect(field()).toHaveAccessibleName("Search notes or run a command");
    expect(screen.getByRole("option", { name: /Settings/ })).toBeInTheDocument();
  });
});
