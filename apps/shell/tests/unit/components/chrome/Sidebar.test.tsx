/**
 * Integration test for the folders-first note-explorer sidebar.
 * Renders against the seeded mock account and verifies the "To review"
 * row, the default folder tree, folder collapse, the absent type filter,
 * navigation, active-row highlighting, and the note
 * create/rename/delete flows.
 */

import { fireEvent, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Sidebar } from "@/components/chrome/Sidebar";
import { type WorkspaceUi, WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { takeNewNote } from "@/lib/notes/new-note";
import { _resetNotesStoreForTests, refetchNotes } from "@/lib/notes/store";
import { publish } from "@/lib/realtime/bus";
import { WORKSPACE_HOME } from "@/lib/routes";
import { sessionStore } from "@/lib/session";
import { applyBookmarks, applyExpandedFolders, getExpandedFolders } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";
import { createWorkspaceUi } from "../../../support/workspace-ui";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  await unlockForTest();
  // The explorer defaults to collapsed folders; most tests interact with
  // leaves, so seed the persisted open set with the seed vault's folders.
  applyExpandedFolders(new Set(["captures", "decisions", "projects"]));
  // Bookmarks are persisted per-device prefs, so they survive into the next
  // suite unless cleared here.
  applyBookmarks([]);
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

/** Find the closest `[data-active]`-bearing button for a row's label. */
function rowButton(label: string): HTMLButtonElement {
  return screen.getByText(label).closest("button") as HTMLButtonElement;
}

/**
 * Render the explorer at `at` (the welcome page unless given), inside `ui`
 * when given. With `showing`, wait for a row with that label first.
 */
async function renderSidebar({
  at = "/welcome",
  showing,
  ui,
}: {
  at?: string;
  showing?: string;
  ui?: WorkspaceUi;
} = {}) {
  const view = renderRouted(
    () =>
      ui ? (
        <WorkspaceUiProvider value={ui}>
          <Sidebar />
        </WorkspaceUiProvider>
      ) : (
        <Sidebar />
      ),
    at,
  );
  if (showing !== undefined) await screen.findByText(showing);
  return view;
}

/** Right-click a row and choose `item` from its menu. */
async function chooseRowMenu(row: string, item: string | RegExp) {
  fireEvent.contextMenu(rowButton(row), { clientX: 100, clientY: 100 });
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

/** Open a row's Agent access level menu: the row menu, then its one entry. */
async function openAccessMenu(rowText: string) {
  await chooseRowMenu(rowText, /^Agent access/);
  await waitFor(() =>
    expect(screen.getByRole("menuitemradio", { name: "Trusted" })).toBeInTheDocument(),
  );
}

/** Choose a level for a row through the explorer's menus. */
async function chooseLevel(rowText: string, level: RegExp) {
  await openAccessMenu(rowText);
  fireEvent.click(screen.getByRole("menuitemradio", { name: level }));
}

describe("Sidebar", () => {
  it("renders the real folder tree (folders-first, the only spatial view)", async () => {
    // Top-level folders derived from the seed note paths.
    await renderSidebar({ showing: "decisions" });
    expect(screen.getByText("captures")).toBeInTheDocument();
    expect(screen.getByText("projects")).toBeInTheDocument();
    // Folders seeded open → leaves are visible without a click.
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
    expect(screen.getByText("2026-05-16")).toBeInTheDocument();
    // No pivot anywhere (folders-only).
    expect(screen.queryByRole("tab", { name: "Project" })).toBeNull();
  });

  it("collapses a folder on click, hiding its notes, then re-expands", async () => {
    await renderSidebar({ showing: "mock-layer" });
    // Collapse the decisions folder → its leaf disappears.
    fireEvent.click(screen.getByText("decisions"));
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    // Re-expand → it returns.
    fireEvent.click(screen.getByText("decisions"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());
  });

  it("offers no type filter: notes have no types", async () => {
    await renderSidebar({ showing: "mock-layer" });
    expect(screen.queryByLabelText("Filter by type")).toBeNull();
  });

  it("navigates to /notes/[id] when a note row is clicked", async () => {
    const { history } = await renderSidebar({ showing: "mock-layer" });
    fireEvent.click(screen.getByText("mock-layer"));
    await waitFor(() => expect(history.get()).toBe("/notes/note-002"));
  });

  it("opens a note's history from its menu", async () => {
    const { history } = await renderSidebar({ showing: "mock-layer" });
    await chooseRowMenu("mock-layer", "History");
    await waitFor(() => expect(history.get()).toBe("/notes/note-002?history=1"));
  });

  it("marks the row matching the current /notes/[id] as active", async () => {
    await renderSidebar({ at: "/notes/note-002", showing: "mock-layer" });
    expect(rowButton("mock-layer").getAttribute("data-active")).toBe("");
  });

  it("renames a note via right-click → Rename → inline edit → Enter", async () => {
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", /Rename/i);
    const input = await screen.findByTestId("rename-input");
    // The box holds the name alone, not the folder path.
    expect(input).toHaveValue("mock-layer");
    fireEvent.input(input, { target: { value: "renamed-row" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(screen.getByText("renamed-row")).toBeInTheDocument());
    expect(screen.queryByText("mock-layer")).toBeNull();
  });

  it("keeps the note in its folder when renamed (a/b/c to d gives a/b/d)", async () => {
    const before = store.notes.get("note-002")?.path ?? "";
    const folder = before.slice(0, before.lastIndexOf("/"));
    expect(folder.length).toBeGreaterThan(0);
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", /Rename/i);
    const input = await screen.findByTestId("rename-input");
    fireEvent.input(input, { target: { value: "d" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(store.notes.get("note-002")?.path).toBe(`${folder}/d`));
  });

  it("keeps a link to a renamed note pointing at it", async () => {
    const ref = store.notes.get("note-001");
    if (!ref) throw new Error("seed changed");
    ref.frontmatter = { project: "[\u005bmock-layer#Why|the pattern]]" };
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", /Rename/i);
    const input = await screen.findByTestId("rename-input");
    fireEvent.input(input, { target: { value: "layered mocks" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(store.notes.get("note-001")?.frontmatter).toEqual({
        project: "[\u005blayered mocks#Why|the pattern]]",
      }),
    );
  });

  it("keeps a link pointing at a note moved through the picker, on screen at once", async () => {
    const ref = store.notes.get("note-001");
    if (!ref) throw new Error("seed changed");
    ref.frontmatter = { project: "[\u005bdecisions/mock-layer]]" };
    await renderSidebar({ showing: "mock-layer" });
    // The write is held, so what the store shows is the overlay.
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const real = transport.notes.updateMetadata.bind(transport.notes);
    vi.spyOn(transport.notes, "updateMetadata").mockImplementation(async (id, patch) => {
      await held;
      return real(id, patch);
    });
    const { createNotesStore } = await import("@/lib/notes/store");
    const { createRoot } = await import("solid-js");
    const view = createRoot(() => createNotesStore());

    await chooseRowMenu("mock-layer", "Move to…");
    fireEvent.click(await screen.findByTestId("move-to-option-captures"));

    await waitFor(() =>
      expect(view.allNotes().find((n) => n.note_id === "note-001")?.frontmatter).toEqual({
        project: "[\u005bmock-layer]]",
      }),
    );
    release();
    await waitFor(() =>
      expect(store.notes.get("note-001")?.frontmatter).toEqual({ project: "[\u005bmock-layer]]" }),
    );
  });

  it("overlays a folder move's links with the rules the write keeps", async () => {
    // "captures" agents can read. A note rule with no note under it yet sits
    // where mock-layer lands, so only the hold the move adds keeps it private.
    await transport.folders.settings.set("captures", "shared");
    await transport.folders.settings.set("captures/decisions/mock-layer", "shared", "file");
    // A second mock-layer, nearer by name, so only the path would reach note-002.
    await transport.notes.createNote({ body: "m", path: "projects/mock-layer" });
    const ref = store.notes.get("note-001");
    if (!ref) throw new Error("seed changed");
    ref.frontmatter = { project: "[[decisions/mock-layer]]" };
    applyExpandedFolders(new Set(["decisions", "captures", "projects"]));
    let release: () => void = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const real = transport.folders.dirs.move.bind(transport.folders.dirs);
    const move = vi.spyOn(transport.folders.dirs, "move").mockImplementation(async (from, to) => {
      await held;
      return real(from, to);
    });
    onTestFinished(() => move.mockRestore());
    await renderSidebar();
    await waitFor(() => expect(screen.getAllByText("mock-layer").length).toBe(2));
    const { createNotesStore } = await import("@/lib/notes/store");
    const { createRoot } = await import("solid-js");
    const view = createRoot(() => createNotesStore());

    fireEvent.dragStart(rowButton("decisions"));
    fireEvent.dragOver(rowButton("captures"));
    fireEvent.drop(rowButton("captures"));

    const note = (id: string) => view.allNotes().find((n) => n.note_id === id);
    await waitFor(() => expect(note("note-002")?.path).toBe("captures/decisions/mock-layer"));
    expect(note("note-001")?.frontmatter).toEqual({ project: "[[decisions/mock-layer]]" });
    release();
  });

  it("shows what a folder move wrote once it lands, not what it overlaid", async () => {
    const ref = store.notes.get("note-001");
    if (!ref) throw new Error("seed changed");
    ref.frontmatter = { project: "[[decisions/mock-layer]]" };
    applyExpandedFolders(new Set(["decisions", "captures", "projects"]));
    // The write lands, but writes something other than the overlay showed.
    const real = transport.folders.dirs.move.bind(transport.folders.dirs);
    const move = vi.spyOn(transport.folders.dirs, "move").mockImplementation(async (from, to) => {
      const out = await real(from, to);
      const written = store.notes.get("note-001");
      if (written) written.frontmatter = { project: "[[written]]" };
      return out;
    });
    onTestFinished(() => move.mockRestore());
    await renderSidebar({ showing: "mock-layer" });
    const { createNotesStore } = await import("@/lib/notes/store");
    const { createRoot } = await import("solid-js");
    const view = createRoot(() => createNotesStore());

    fireEvent.dragStart(rowButton("decisions"));
    fireEvent.dragOver(rowButton("captures"));
    fireEvent.drop(rowButton("captures"));

    const note = (id: string) => view.allNotes().find((n) => n.note_id === id);
    await waitFor(() => expect(move).toHaveBeenCalled());
    await waitFor(() => expect(note("note-001")?.frontmatter).toEqual({ project: "[[written]]" }));
    expect(note("note-002")?.path).toBe("captures/decisions/mock-layer");
  });

  it("refuses a / typed into the rename box, and one pasted in", async () => {
    const before = store.notes.get("note-002")?.path;
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", /Rename/i);
    const input = await screen.findByTestId("rename-input");
    const typed = fireEvent.keyDown(input, { key: "/" });
    expect(typed).toBe(false); // default prevented: the character never lands
    expect(screen.getByRole("alert")).toHaveTextContent(/can't contain/);

    fireEvent.input(input, { target: { value: "elsewhere/moved" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(/can't contain/)).toBeInTheDocument());
    expect(store.notes.get("note-002")?.path).toBe(before);
  });

  it("one-click 'Move to trash' soft-deletes an unreferenced note", async () => {
    await renderSidebar({ showing: "mock-layer" });

    // mock-layer has no inbound refs, so a single click trashes it (no confirm).
    await chooseRowMenu("mock-layer", /Move to trash/i);

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
  });

  it("returns to the workspace, not the public site, when the open note is deleted", async () => {
    // Viewing the note that is about to be trashed. Leaving the user here
    // leaves a live editor over a file in the trash: still typeable, and the
    // next save targets a deleted note.
    const { history } = await renderSidebar({ at: "/notes/note-002", showing: "mock-layer" });

    await chooseRowMenu("mock-layer", /Move to trash/i);

    await waitFor(() => expect(history.get()).toBe(WORKSPACE_HOME));
  });

  it("stays put when a note you are not viewing is deleted", async () => {
    // The counterpart: navigating away from an unrelated delete would be its
    // own bug, yanking the user out of what they were reading.
    const { history } = await renderSidebar({ at: "/notes/note-001", showing: "mock-layer" });

    await chooseRowMenu("mock-layer", /Move to trash/i);

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    expect(history.get()).toBe("/notes/note-001");
  });

  it("surfaces danglers in a dialog when deleting a referenced note", async () => {
    // Make note-001 link to note-002, so deleting note-002 would dangle it.
    const ref = store.notes.get("note-001");
    if (ref) {
      store.notes.set("note-001", {
        ...ref,
        frontmatter: { ...ref.frontmatter, supersedes: "[\u005bmock-layer]]" },
      });
    }
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", /Move to trash/i);

    // A referenced note opens the confirm dialog naming the dangler, rather
    // than going straight to trash.
    await waitFor(() => expect(screen.getByText(/references this note/i)).toBeInTheDocument());

    // Confirming moves the note to Trash.
    fireEvent.click(screen.getByRole("button", { name: /Move to Trash/i }));
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
  });

  it("opens the context menu via Shift+F10 on a note row", async () => {
    await renderSidebar({ showing: "mock-layer" });
    const btn = rowButton("mock-layer");
    btn.focus();
    fireEvent.keyDown(btn, { key: "F10", shiftKey: true });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.getByRole("menuitem", { name: /Rename/i })).toBeInTheDocument();
  });

  it("shows a trashed note in the bin (header Trash) and restores it", async () => {
    // Soft-delete a seeded note so it lands in trash.
    const n = store.notes.get("note-002");
    if (n) store.notes.set("note-002", { ...n, deleted_at: "2026-06-20T00:00:00Z" });

    await renderSidebar();
    await waitFor(() => expect(screen.getByTestId("trash-toggle")).toBeInTheDocument());
    // Trashed note is gone from the live tree.
    expect(screen.queryByText("mock-layer")).toBeNull();

    // Open the trash bin via the header Trash icon → the trashed NOTE appears
    // (this is the wiring the bug broke: notes never reached the bin).
    fireEvent.click(screen.getByTestId("trash-toggle"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    // Restore → it leaves the bin and the note is live again.
    fireEvent.click(screen.getByRole("button", { name: /Restore mock-layer/i }));
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    const after = (await transport.notes.list()).find((x) => x.note_id === "note-002");
    expect(after?.deleted_at ?? null).toBeNull();
  });

  it("restoring a note from a trashed folder unfiles it (no folder resurrection)", async () => {
    // note-002 is decisions/mock-layer. Delete the whole "decisions" folder:
    // trashes the folder marker and cascades mock-layer to the bin.
    await transport.folders.dirs.delete("decisions");

    await renderSidebar();
    await waitFor(() => expect(screen.getByTestId("trash-toggle")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("trash-toggle"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    // Restore the single note. Its folder was trashed too, so it must NOT
    // resurrect "decisions" — the note returns to Unfiled, keeping its name.
    fireEvent.click(screen.getByRole("button", { name: /Restore mock-layer/i }));
    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.deleted_at ?? null).toBeNull();
      expect(n?.path).toBe("mock-layer");
    });
    // The deleted folder stays trashed (not pulled back into the live tree).
    const folders = await transport.folders.dirs.list({ include_deleted: true });
    expect(folders.find((f) => f.folder_path === "decisions")?.deleted_at).toBeTruthy();
  });

  it("restoring to Unfiled at a taken name takes the next free one, and says so", async () => {
    // note-002 is decisions/mock-layer; its folder goes to the trash with it,
    // and a note named "Mock-Layer" takes its top-level name meanwhile.
    await transport.folders.dirs.delete("decisions");
    await transport.notes.createNote({ body: "", path: "Mock-Layer" });

    await renderSidebar();
    await waitFor(() => expect(screen.getByTestId("trash-toggle")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("trash-toggle"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /Restore mock-layer/i }));
    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.deleted_at ?? null).toBeNull();
      expect(n?.path).toBe("mock-layer 2");
    });
    await screen.findByText(
      'A note named "mock-layer" is already there, so it came back as "mock-layer 2".',
    );
  });

  /* ── Trash: deleting for good takes a second click ── */

  /** Render, open the bin, and spy on both purges (calls go through). */
  async function openBin(waitForRow: string) {
    const notePurge = vi.spyOn(transport.notes, "purge");
    const folderPurge = vi.spyOn(transport.folders.dirs, "purge");
    onTestFinished(() => {
      notePurge.mockRestore();
      folderPurge.mockRestore();
    });
    await renderSidebar();
    fireEvent.click(await screen.findByTestId("trash-toggle", {}, { timeout: 3000 }));
    await waitFor(() => expect(screen.getByText(waitForRow)).toBeInTheDocument());
    return { notePurge, folderPurge };
  }

  function trashNote002() {
    const n = store.notes.get("note-002");
    if (!n) throw new Error("seed changed");
    store.notes.set("note-002", { ...n, deleted_at: "2026-06-20T00:00:00Z" });
  }

  it("arms Delete permanently on the first click and deletes only on the second", async () => {
    trashNote002();
    const { notePurge } = await openBin("mock-layer");

    fireEvent.click(screen.getByRole("button", { name: "Delete mock-layer permanently" }));
    // Armed: the button says what the next click does, and nothing is gone.
    const armed = await screen.findByRole("button", {
      name: "Delete forever? (mock-layer)",
    });
    expect(armed).toHaveTextContent("Delete forever?");
    expect(notePurge).not.toHaveBeenCalled();
    expect(store.notes.has("note-002")).toBe(true);

    fireEvent.click(armed);
    await waitFor(() => expect(notePurge).toHaveBeenCalledWith("note-002"));
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    expect(store.notes.has("note-002")).toBe(false);
  });

  it("disarms Delete permanently on Escape, on the pointer leaving, and on blur", async () => {
    trashNote002();
    const { notePurge } = await openBin("mock-layer");
    const button = screen.getByRole("button", { name: "Delete mock-layer permanently" });
    const armedName = "Delete forever? (mock-layer)";

    fireEvent.click(button);
    await screen.findByRole("button", { name: armedName });
    fireEvent.keyDown(button, { key: "Escape" });
    await screen.findByRole("button", { name: "Delete mock-layer permanently" });

    fireEvent.click(button);
    await screen.findByRole("button", { name: armedName });
    fireEvent.mouseLeave(button);
    await screen.findByRole("button", { name: "Delete mock-layer permanently" });

    fireEvent.click(button);
    await screen.findByRole("button", { name: armedName });
    fireEvent.blur(button);
    await screen.findByRole("button", { name: "Delete mock-layer permanently" });

    // Each click after a disarm only armed it again.
    expect(notePurge).not.toHaveBeenCalled();
    expect(store.notes.has("note-002")).toBe(true);
  });

  it("arms Delete permanently on a folder, and the bin matches the vault after it goes", async () => {
    // note-002 (decisions/mock-layer) goes to the bin with its folder.
    await transport.folders.dirs.delete("decisions");
    const { folderPurge } = await openBin("mock-layer");

    fireEvent.click(screen.getByRole("button", { name: "Delete decisions permanently" }));
    // Armed: it says the folder's note goes with it.
    const armed = await screen.findByRole("button", {
      name: "Delete folder and 1 note forever? (decisions)",
    });
    expect(armed).toHaveTextContent("Delete folder and 1 note forever?");
    expect(folderPurge).not.toHaveBeenCalled();

    fireEvent.click(armed);
    await waitFor(() =>
      expect(folderPurge).toHaveBeenCalledWith("decisions", { notes: ["note-002"] }),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /Delete decisions/ })).toBeNull(),
    );
    // No stale rows: what the bin shows is what the vault still holds in the
    // trash. Purging a folder takes its trashed notes with it.
    const trashedNotes = (await transport.notes.list({ include_deleted: true }))
      .filter((n) => n.deleted_at !== null)
      .map((n) => n.note_id);
    const trashedFolders = (await transport.folders.dirs.list({ include_deleted: true })).filter(
      (f) => f.deleted_at !== null,
    );
    expect(trashedFolders).toEqual([]);
    expect(trashedNotes).not.toContain("note-002");
    expect(store.notes.has("note-002")).toBe(false);
    await screen.findByText("Trash is empty.");
  });

  it("deletes only the notes a folder's armed label counted", async () => {
    await transport.folders.dirs.delete("decisions");
    const { folderPurge } = await openBin("mock-layer");

    fireEvent.click(screen.getByRole("button", { name: "Delete decisions permanently" }));
    await screen.findByRole("button", {
      name: "Delete folder and 1 note forever? (decisions)",
    });
    // A note lands in the bin under the folder while it is armed.
    const late = await transport.notes.createNote({ body: "x", path: "decisions/late" });
    await transport.notes.delete(late.note_id);
    refetchNotes();
    await screen.findByText("late");
    const armed = screen.getByRole("button", {
      name: "Delete folder and 1 note forever? (decisions)",
    });

    fireEvent.click(armed);
    await waitFor(() =>
      expect(folderPurge).toHaveBeenCalledWith("decisions", { notes: ["note-002"] }),
    );
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    expect(store.notes.has("note-002")).toBe(false);
    expect(store.notes.has(late.note_id)).toBe(true);
    expect(screen.getByText("late")).toBeInTheDocument();
  });

  it("names no notes when a trashed folder holds none", async () => {
    await transport.folders.dirs.create("empty");
    await transport.folders.dirs.delete("empty");
    const { folderPurge } = await openBin("empty");

    fireEvent.click(screen.getByRole("button", { name: "Delete empty permanently" }));
    const armed = await screen.findByRole("button", {
      name: "Delete folder forever? (empty)",
    });
    expect(armed).toHaveTextContent("Delete folder forever?");
    fireEvent.click(armed);
    await waitFor(() => expect(folderPurge).toHaveBeenCalledWith("empty", { notes: [] }));
  });

  it("arms Empty trash on the first click and empties only on the second", async () => {
    await transport.folders.dirs.delete("decisions");
    const { notePurge, folderPurge } = await openBin("mock-layer");

    fireEvent.click(screen.getByRole("button", { name: "Empty trash" }));
    // The folder and its note: what the label counts is what goes.
    const armed = await screen.findByRole("button", { name: "Delete 2 items forever?" });
    expect(notePurge).not.toHaveBeenCalled();
    expect(folderPurge).not.toHaveBeenCalled();

    fireEvent.click(armed);
    // The folder takes its note in the same write.
    await waitFor(() =>
      expect(folderPurge).toHaveBeenCalledWith("decisions", { notes: ["note-002"] }),
    );
    await screen.findByText("Trash is empty.");
    expect(notePurge).not.toHaveBeenCalled();
    expect(store.notes.has("note-002")).toBe(false);
  });

  it("empties only what was in the bin when Empty trash was armed", async () => {
    trashNote002();
    const { notePurge } = await openBin("mock-layer");

    fireEvent.click(screen.getByRole("button", { name: "Empty trash" }));
    await screen.findByRole("button", { name: "Delete 1 item forever?" });
    // A note goes to the trash while it is armed.
    await transport.notes.delete("note-001");
    refetchNotes();
    await screen.findByText("2026-05-16");
    const armed = screen.getByRole("button", { name: "Delete 1 item forever?" });

    fireEvent.click(armed);
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    expect(notePurge).toHaveBeenCalledTimes(1);
    expect(notePurge).toHaveBeenCalledWith("note-002");
    expect(store.notes.has("note-001")).toBe(true);
    expect(screen.getByText("2026-05-16")).toBeInTheDocument();
  });

  it("leaves a note restored while Empty trash was armed", async () => {
    trashNote002();
    const n1 = store.notes.get("note-001");
    if (!n1) throw new Error("seed changed");
    store.notes.set("note-001", { ...n1, deleted_at: "2026-06-20T00:00:00Z" });
    const { notePurge } = await openBin("mock-layer");

    fireEvent.click(screen.getByRole("button", { name: "Empty trash" }));
    await screen.findByRole("button", { name: "Delete 2 items forever?" });
    // Brought back while it is armed (another tab, say): it is live again.
    await transport.notes.restore("note-001");
    refetchNotes();
    await waitFor(() => expect(screen.queryByText("2026-05-16")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "Delete 2 items forever?" }));
    await screen.findByText("Trash is empty.");
    expect(notePurge).toHaveBeenCalledTimes(1);
    expect(notePurge).toHaveBeenCalledWith("note-002");
    expect(store.notes.get("note-001")?.deleted_at).toBeNull();
  });

  it("says how many went when Empty trash stops partway", async () => {
    for (const id of ["note-001", "note-002", "note-003"]) {
      const n = store.notes.get(id);
      if (!n) throw new Error("seed changed");
      store.notes.set(id, { ...n, deleted_at: "2026-06-20T00:00:00Z" });
    }
    const realPurge = transport.notes.purge;
    const { notePurge } = await openBin("mock-layer");
    let calls = 0;
    notePurge.mockImplementation(async (noteId) => {
      calls += 1;
      if (calls === 2) throw new Error("offline");
      return realPurge(noteId);
    });

    fireEvent.click(screen.getByRole("button", { name: "Empty trash" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete 3 items forever?" }));
    await screen.findByText("Deleted 1 of 3 items, then it failed. 2 are still in the trash.");
    expect(notePurge).toHaveBeenCalledTimes(2);
    // The bin shows what is left.
    await waitFor(() =>
      expect(screen.getAllByRole("button", { name: /^Restore / })).toHaveLength(2),
    );
  });

  it("disarms Empty trash on Escape", async () => {
    trashNote002();
    const { notePurge } = await openBin("mock-layer");
    const button = screen.getByRole("button", { name: "Empty trash" });

    // The Escape that disarms stops there, so it does not also close a drawer
    // or clear a selection through a document-level listener.
    const onDocumentEscape = vi.fn();
    document.addEventListener("keydown", onDocumentEscape);
    onTestFinished(() => document.removeEventListener("keydown", onDocumentEscape));

    fireEvent.click(button);
    await screen.findByRole("button", { name: "Delete 1 item forever?" });
    fireEvent.keyDown(button, { key: "Escape" });
    await screen.findByRole("button", { name: "Empty trash" });
    expect(onDocumentEscape).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(notePurge).not.toHaveBeenCalled();
  });

  it("disarms on Escape with focus elsewhere, as after a click in Safari", async () => {
    trashNote002();
    const { notePurge } = await openBin("mock-layer");
    const button = screen.getByRole("button", { name: "Empty trash" });
    const onDocumentEscape = vi.fn();
    document.addEventListener("keydown", onDocumentEscape);
    onTestFinished(() => document.removeEventListener("keydown", onDocumentEscape));

    fireEvent.click(button);
    await screen.findByRole("button", { name: "Delete 1 item forever?" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    await screen.findByRole("button", { name: "Empty trash" });
    expect(onDocumentEscape).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(notePurge).not.toHaveBeenCalled();
  });

  /* ── 04c: right-click create ── */

  it("right-clicking a folder offers New note/folder and creates inside it", async () => {
    await renderSidebar({ showing: "decisions" });

    fireEvent.contextMenu(screen.getByText("decisions"), { clientX: 50, clientY: 50 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    // Create items appear on the folder menu.
    expect(screen.getByRole("menuitem", { name: "New note" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "New folder" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Move to trash/i })).toBeInTheDocument();

    // New note from a folder creates INSIDE it (path prefixed by the folder).
    fireEvent.click(screen.getByRole("menuitem", { name: "New note" }));
    await waitFor(async () => {
      const all = await transport.notes.list();
      const created = all.find(
        (n) => n.path?.startsWith("decisions/") && n.path !== "decisions/mock-layer",
      );
      expect(created).toBeDefined();
    });
  });

  it("names a second new note in a folder 'untitled 2', not the first one's name", async () => {
    await renderSidebar({ showing: "decisions" });
    const newNoteIn = async (folder: string, name: string) => {
      await chooseRowMenu(folder, "New note");
      await waitFor(() => expect(screen.getByText(name)).toBeInTheDocument());
    };

    await newNoteIn("decisions", "untitled");
    await newNoteIn("decisions", "untitled 2");

    const paths = (await transport.notes.list()).flatMap((n) => (n.path ? [n.path] : []));
    expect(paths.filter((p) => p.startsWith("decisions/untitled")).sort()).toEqual([
      "decisions/untitled",
      "decisions/untitled 2",
    ]);
  });

  it("Agent access → Trusted persists in one step, and the row is marked", async () => {
    await renderSidebar({ showing: "decisions" });

    await chooseLevel("decisions", /^Trusted$/);

    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        { folder_path: "decisions", access: "trusted", kind: "folder" },
      ]),
    );
    // Visible in the tree, so the level is something the user can see rather
    // than remember.
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Trusted, set here" })).toBeInTheDocument(),
    );
  });

  it("the level menu says what applies when the row has no rule of its own", async () => {
    await transport.folders.settings.set("decisions", "shared");
    await renderSidebar({ showing: "mock-layer" });
    await openAccessMenu("mock-layer");
    const current = screen.getByRole("menuitemradio", { name: "Inherited: shared" });
    expect(current).toBeDisabled();
    expect(current).toHaveAttribute("aria-checked", "true");
    // Every level is offered, each with its one-line description.
    for (const name of ["Private", "Shared", "Trusted"]) {
      const item = screen.getByRole("menuitemradio", { name });
      expect(item).toHaveAccessibleDescription(/./);
      expect(item).toHaveAttribute("aria-checked", "false");
    }
  });

  it("stepping a trusted folder down to Shared keeps it shared", async () => {
    // The old trust toggle deleted the whole rule, so "untrust" made a shared
    // folder private.
    await transport.folders.settings.set("decisions", "trusted");
    await renderSidebar({ showing: "decisions" });

    await chooseLevel("decisions", /^Shared$/);

    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        { folder_path: "decisions", access: "shared", kind: "folder" },
      ]),
    );
  });

  it("Inherit drops the row's own rule", async () => {
    await transport.folders.settings.set("decisions", "shared");
    await renderSidebar({ showing: "decisions" });

    await chooseLevel("decisions", /^Inherit/);

    await waitFor(async () => expect(await transport.folders.settings.list()).toEqual([]));
  });

  it("right-clicking a note offers create items that create as a sibling", async () => {
    await renderSidebar({ showing: "mock-layer" });

    fireEvent.contextMenu(rowButton("mock-layer"), { clientX: 100, clientY: 100 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.getByRole("menuitem", { name: "New note" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Rename/i })).toBeInTheDocument();

    // New note from a note row creates as a SIBLING (same parent: decisions).
    fireEvent.click(screen.getByRole("menuitem", { name: "New note" }));
    await waitFor(async () => {
      const all = await transport.notes.list();
      const created = all.find(
        (n) => n.path?.startsWith("decisions/") && n.path !== "decisions/mock-layer",
      );
      expect(created).toBeDefined();
    });
  });

  it("right-clicking empty explorer space opens the create menu at root", async () => {
    await renderSidebar({ showing: "mock-layer" });

    // Right-click the scroll container background (target = currentTarget).
    const scroll = screen.getByTestId("sidebar-scroll");
    fireEvent.contextMenu(scroll, { clientX: 10, clientY: 200 });
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    expect(screen.getByRole("menuitem", { name: "New note" })).toBeInTheDocument();

    // New folder from empty-space creates at root.
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    await waitFor(() => expect(screen.getByTestId("new-folder-input")).toBeInTheDocument());
  });

  /* ── 04c: inline folder creation (no window.prompt) ── */

  it("creates a folder inline: type a name + Enter commits, no browser prompt", async () => {
    const promptSpy = vi.spyOn(window, "prompt");
    await renderSidebar();
    await waitFor(() => expect(screen.getByTestId("create-button")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("create-button"));
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));

    const input = await screen.findByTestId("new-folder-input");
    expect(input).toBeInTheDocument();
    expect((input as HTMLInputElement).value).toBe("untitled");
    fireEvent.input(input, { target: { value: "from-inline" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(async () => {
      const folders = await transport.folders.dirs.list();
      expect(folders.find((f) => f.folder_path === "from-inline")).toBeDefined();
    });
    expect(promptSpy).not.toHaveBeenCalled();
    promptSpy.mockRestore();
  });

  it("asks for the default level on a folder or note made from the create menu", async () => {
    const dirs = vi.spyOn(transport.folders.dirs, "create");
    const notes = vi.spyOn(transport.notes, "createNote");
    await renderSidebar();
    await waitFor(() => expect(screen.getByTestId("create-button")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("create-button"));
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    const input = await screen.findByTestId("new-folder-input");
    fireEvent.input(input, { target: { value: "stamped" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(dirs).toHaveBeenCalledWith("stamped", { stampDefault: true }));

    fireEvent.click(screen.getByTestId("create-button"));
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "New note" }));
    await waitFor(() => expect(notes).toHaveBeenCalled());
    expect(notes.mock.calls[0]?.[0].stampDefault).toBe(true);
    // Made at the top level, it has a name to go to if the default would share it.
    expect(notes.mock.calls[0]?.[0].topLevelName).toBe("untitled");
    dirs.mockRestore();
    notes.mockRestore();
  });

  it("Escape cancels inline folder creation and creates nothing", async () => {
    const before = (await transport.folders.dirs.list()).length;
    await renderSidebar();
    await waitFor(() => expect(screen.getByTestId("create-button")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("create-button"));
    await waitFor(() => expect(screen.getByTestId("context-menu")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    const input = await screen.findByTestId("new-folder-input");
    fireEvent.keyDown(input, { key: "Escape" });

    await waitFor(() => expect(screen.queryByTestId("new-folder-input")).toBeNull());
    const after = (await transport.folders.dirs.list()).length;
    expect(after).toBe(before); // nothing created
  });

  /* ── 04c: drag-and-drop / paste-move reorg ── */

  /** Rename a note row through its menu, typing `value` and pressing Enter. */
  const renameNote = async (row: string, value: string) => {
    await chooseRowMenu(row, /Rename/i);
    const input = await screen.findByTestId("rename-input");
    fireEvent.input(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter" });
    return input;
  };

  it("refuses a name holding a character links use, saying why beside the box", async () => {
    const before = store.notes.get("note-002")?.path;
    await renderSidebar({ showing: "mock-layer" });

    const input = await renameNote("mock-layer", "Plan #2");

    expect(await screen.findByRole("alert")).toHaveTextContent(/used for links between notes/);
    expect(input).toBeInTheDocument();
    expect(store.notes.get("note-002")?.path).toBe(before);
  });

  it("refuses a rename onto a name another note has in the folder, ignoring case", async () => {
    await transport.notes.createNote({ body: "", path: "decisions/Other" });
    refetchNotes();
    await renderSidebar({ showing: "Other" });

    await renameNote("mock-layer", "other");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      'A note named "other" is already there.',
    );
    expect(store.notes.get("note-002")?.path).toBe("decisions/mock-layer");
  });

  it("refuses a move onto a path another note has, ignoring case", async () => {
    await transport.notes.createNote({ body: "", path: "captures/Mock-Layer" });
    refetchNotes();
    await renderSidebar({ showing: "Mock-Layer" });

    await chooseRowMenu("mock-layer", "Move to…");
    fireEvent.click(await screen.findByTestId("move-to-option-captures"));

    expect(
      await screen.findByText('A note named "mock-layer" is already there.'),
    ).toBeInTheDocument();
    expect(store.notes.get("note-002")?.path).toBe("decisions/mock-layer");
  });

  it("refuses a folder rename that lands a note on another's path, ignoring case", async () => {
    await transport.notes.createNote({ body: "", path: "Choices/mock-layer" });
    refetchNotes();
    await renderSidebar({ showing: "decisions" });

    await renameFolder("decisions", "choices");

    expect(await screen.findByRole("alert")).toHaveTextContent(/already there/);
    expect(store.notes.get("note-002")?.path).toBe("decisions/mock-layer");
  });

  it("renames a folder whose notes already share a path in different cases", async () => {
    // Held as they are: opening the vault would otherwise mend the pair first.
    const held = vi.spyOn(transport.notes, "repairDuplicatePaths").mockResolvedValue(false);
    onTestFinished(() => held.mockRestore());
    const twin = await transport.notes.createNote({ body: "", path: "decisions/Mock-Layer" });
    refetchNotes();
    await renderSidebar({ showing: "Mock-Layer" });

    await renameFolder("decisions", "choices");

    await waitFor(() => expect(store.notes.get("note-002")?.path).toBe("choices/mock-layer"));
    expect(store.notes.get(twin.note_id)?.path).toBe("choices/Mock-Layer");
    expect(screen.queryByText(/already there/)).not.toBeInTheDocument();
  });

  it("refuses naming Unfiled where a note it would file is already", async () => {
    const loose = await transport.notes.createNote({ body: "x" });
    const kept = store.notes.get(loose.note_id);
    if (!kept) throw new Error("not made");
    kept.unfiled_name = "Plan";
    await transport.notes.createNote({ body: "", path: "Inbox/plan" });
    refetchNotes();
    await renderSidebar({ showing: "Unfiled" });
    await chooseRowMenu("Unfiled", "Rename");
    const input = await screen.findByRole("textbox");
    fireEvent.input(input, { target: { value: "Inbox" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(await screen.findByRole("alert")).toHaveTextContent(/already there/);
    expect(store.notes.get(loose.note_id)?.path).toBeNull();
  });

  /* ── Move to… ─────────────────────────────────────────────────────────────
   *
   * Replaces Cut/Paste, which only ever worked on folders: Cut on a note put
   * something in a clipboard that only the folder paste-move read, so the note
   * menu's Cut item did nothing at all.
   */

  it("moves a note into a folder through the picker", async () => {
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", "Move to…");

    await waitFor(() => expect(screen.getByTestId("move-to-query")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("move-to-option-captures"));

    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.path).toBe("captures/mock-layer");
    });
  });

  it("unfiles a note by picking the vault root", async () => {
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", "Move to…");

    await waitFor(() => expect(screen.getByTestId("move-to-query")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("move-to-option-__root__"));

    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.path).toBe("mock-layer");
    });
  });

  it("moving a folder rewrites descendant note paths and moves the marker", async () => {
    const extra = await transport.notes.createNote({ body: null });
    await transport.notes.updateMetadata(extra.note_id, { path: "decisions/child-note" });

    await renderSidebar({ showing: "decisions" });

    await chooseRowMenu("decisions", "Move to…");

    await waitFor(() => expect(screen.getByTestId("move-to-query")).toBeInTheDocument());
    fireEvent.click(screen.getByTestId("move-to-option-captures"));

    await waitFor(async () => {
      const all = await transport.notes.list();
      expect(all.find((n) => n.note_id === "note-002")?.path).toBe("captures/decisions/mock-layer");
      expect(all.find((n) => n.note_id === extra.note_id)?.path).toBe(
        "captures/decisions/child-note",
      );
    });

    const folders = await transport.folders.dirs.list();
    expect(folders.find((f) => f.folder_path === "captures/decisions")).toBeDefined();
    expect(folders.find((f) => f.folder_path === "decisions")).toBeUndefined();
  });

  it("shows a folder dropped on a closed folder where it landed", async () => {
    // "captures" closed, "decisions" open, as the user left them.
    applyExpandedFolders(new Set(["decisions"]));
    await renderSidebar({ showing: "mock-layer" });

    fireEvent.dragStart(rowButton("decisions"));
    fireEvent.dragOver(rowButton("captures"));
    fireEvent.drop(rowButton("captures"));

    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.path).toBe("captures/decisions/mock-layer");
    });
    // The target opened, and the moved folder kept its own open state.
    expect(rowButton("captures")).toHaveAttribute("aria-expanded", "true");
    expect(rowButton("decisions")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
  });

  it("says so when a move keeps a private folder private", async () => {
    await transport.folders.settings.set("captures", "shared");
    applyExpandedFolders(new Set(["decisions"]));
    await renderSidebar({ showing: "mock-layer" });

    fireEvent.dragStart(rowButton("decisions"));
    fireEvent.dragOver(rowButton("captures"));
    fireEvent.drop(rowButton("captures"));

    expect(await screen.findByTestId("toast")).toHaveTextContent(
      /"decisions" stayed private\. It's now in "captures", which agents can read\./,
    );
  });

  it("moves a folder beside its same-named shared note, and says the note is now private", async () => {
    await transport.folders.settings.set("captures", "shared");
    await transport.notes.createNote({ body: "", path: "decisions" });
    await transport.folders.settings.set("decisions", "shared", "file");
    applyExpandedFolders(new Set(["decisions"]));
    await renderSidebar({ showing: "mock-layer" });
    const folderRow = screen
      .getAllByText("decisions")
      .map((el) => el.closest("button"))
      .find((b) => b?.hasAttribute("aria-expanded")) as HTMLButtonElement;

    fireEvent.dragStart(folderRow);
    fireEvent.dragOver(rowButton("captures"));
    fireEvent.drop(rowButton("captures"));

    expect(await screen.findByTestId("toast")).toHaveTextContent(
      'The note "decisions" is now private, because the folder "decisions" kept its private level in "captures". Rename one of them, then share the note again.',
    );
  });

  it("renaming Unfiled files its notes in a folder of that name", async () => {
    const note = await transport.notes.createNote({ body: "x" });
    await renderSidebar({ showing: "Unfiled" });
    await chooseRowMenu("Unfiled", "Rename");

    const input = await screen.findByRole("textbox");
    fireEvent.input(input, { target: { value: "Inbox" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(async () => {
      const filed = (await transport.notes.list()).find((n) => n.note_id === note.note_id);
      expect(filed?.path).toMatch(/^Inbox\//);
    });
    await waitFor(() => expect(screen.queryByText("Unfiled")).toBeNull());
    expect(rowButton("Inbox")).toHaveAttribute("aria-expanded", "true");
  });

  const renameFolder = async (row: string, value: string) => {
    await chooseRowMenu(row, "Rename");
    const input = (await screen.findByTestId("rename-input")) as HTMLInputElement;
    expect(input.value).toBe(row);
    fireEvent.input(input, { target: { value } });
    fireEvent.keyDown(input, { key: "Enter" });
  };

  it("renames a folder, taking its notes, open state and level with it", async () => {
    await transport.folders.settings.set("decisions", "shared");
    applyExpandedFolders(new Set(["decisions"]));
    await renderSidebar({ showing: "mock-layer" });

    await renameFolder("decisions", "choices");

    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.path).toBe("choices/mock-layer");
    });
    expect(rowButton("choices")).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByText("decisions")).toBeNull();
    expect(await transport.folders.settings.list()).toEqual([
      { folder_path: "choices", access: "shared", kind: "folder" },
    ]);
  });

  it("renames a nested folder within its parent", async () => {
    await transport.folders.dirs.create("decisions/old");
    applyExpandedFolders(new Set(["decisions"]));
    await renderSidebar({ showing: "old" });

    await renameFolder("old", "new");

    await waitFor(async () => {
      const paths = (await transport.folders.dirs.list()).map((f) => f.folder_path);
      expect(paths).toContain("decisions/new");
      expect(paths).not.toContain("decisions/old");
    });
  });

  it("keeps a folder's bookmark pointing at it through a rename", async () => {
    await transport.folders.dirs.create("decisions/inner");
    applyExpandedFolders(new Set());
    applyBookmarks([
      { kind: "folder", folderPath: "decisions" },
      { kind: "folder", folderPath: "decisions/inner" },
    ]);
    await renderSidebar();
    const row = await waitFor(() => screen.getByTestId("bookmark-folder:decisions"));
    expect(row).toBeInTheDocument();
    const tree = within(screen.getByTestId("sidebar"));
    const folderRow = tree
      .getAllByText("decisions")
      .map((el) => el.closest("button") as HTMLButtonElement)
      .find((b) => b.hasAttribute("aria-expanded")) as HTMLButtonElement;
    fireEvent.contextMenu(folderRow);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = await screen.findByTestId("rename-input");
    fireEvent.input(input, { target: { value: "choices" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(screen.getByTestId("bookmark-folder:choices")).toBeInTheDocument());
    // Opening a nested folder's bookmark opens it and every folder above it.
    const treeRow = (name: string) =>
      tree
        .getAllByText(name)
        .map((el) => el.closest("button"))
        .find((b) => b?.hasAttribute("aria-expanded"));
    expect(treeRow("choices")).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByTestId("bookmark-folder:choices/inner"));
    await waitFor(() => expect(treeRow("choices")).toHaveAttribute("aria-expanded", "true"));
    expect(treeRow("inner")).toHaveAttribute("aria-expanded", "true");
    applyBookmarks([]);
  });

  it("says why a folder can't take the name of one that exists", async () => {
    await renderSidebar({ showing: "captures" });

    await renameFolder("captures", "decisions");

    expect(await screen.findByText(/already exists/i)).toBeInTheDocument();
    expect(rowButton("captures")).toBeInTheDocument();
  });

  it("does not let a folder take the name Unfiled", async () => {
    await renderSidebar({ showing: "captures" });

    await renameFolder("captures", "Unfiled");

    expect(await screen.findByText(/used for notes with no folder/)).toBeInTheDocument();
  });

  it("says so when a restore keeps a note private", async () => {
    await renderSidebar({ showing: "mock-layer" });
    await transport.notes.delete("note-002");
    await transport.folders.settings.set("decisions", "shared");
    // The real transport adds this rule; the fake one restores plainly.
    const restore = transport.notes.restore;
    vi.spyOn(transport.notes, "restore").mockImplementation(async (id) => {
      const restored = await restore(id);
      await transport.folders.settings.set("decisions/mock-layer", "private", "file");
      return restored;
    });
    refetchNotes();

    fireEvent.click(await screen.findByTestId("trash-toggle"));
    fireEvent.click(await screen.findByRole("button", { name: /Restore mock-layer/i }));

    expect(await screen.findByTestId("toast")).toHaveTextContent(
      /"mock-layer" stayed private\. It's now in "decisions", which agents can read\./,
    );
    vi.restoreAllMocks();
  });

  it("says which one gave way when a restored folder meets a private note of its name", async () => {
    await transport.folders.dirs.delete("decisions");
    // The real transport narrows the folder; the fake one restores plainly.
    const restore = transport.folders.dirs.restore;
    vi.spyOn(transport.folders.dirs, "restore").mockImplementation(async (path) => ({
      ...(await restore(path)),
      narrowed: [{ path: "decisions", effect: "folder-now-private" }],
    }));
    await renderSidebar();
    await waitFor(() => expect(screen.getByTestId("trash-toggle")).toBeInTheDocument());

    fireEvent.click(screen.getByTestId("trash-toggle"));
    fireEvent.click(await screen.findByRole("button", { name: /Restore decisions/i }));

    expect(await screen.findByTestId("toast")).toHaveTextContent(
      'The folder "decisions" is now private, because the note "decisions" is private. Rename one of them, then share the folder again.',
    );
    vi.restoreAllMocks();
  });

  // Two open levels on one name: the stricter one wins, and the toast says
  // which item changed to which level.
  for (const { effect, text } of [
    {
      effect: "folder-now-shared",
      text: 'The folder "decisions" is now shared, because the note "decisions" is shared. Rename one of them, then make the folder trusted again.',
    },
    {
      effect: "note-now-shared",
      text: 'The note "decisions" is now shared, because the folder "decisions" kept its shared level. Rename one of them, then make the note trusted again.',
    },
  ] as const) {
    it(`says which one narrowed when a restored folder meets a note of its name: ${effect}`, async () => {
      await transport.folders.dirs.delete("decisions");
      const restore = transport.folders.dirs.restore;
      vi.spyOn(transport.folders.dirs, "restore").mockImplementation(async (path) => ({
        ...(await restore(path)),
        narrowed: [{ path: "decisions", effect }],
      }));
      await renderSidebar();
      await waitFor(() => expect(screen.getByTestId("trash-toggle")).toBeInTheDocument());

      fireEvent.click(screen.getByTestId("trash-toggle"));
      fireEvent.click(await screen.findByRole("button", { name: /Restore decisions/i }));

      expect(await screen.findByTestId("toast")).toHaveTextContent(text);
      vi.restoreAllMocks();
    });
  }

  // A note coming back meets a folder of its name: either one can give way.
  for (const { effect, text, gave } of [
    {
      gave: "the folder, when the note is private",
      effect: "folder-now-private",
      text: 'The folder "mock-layer" is now private, because the note "mock-layer" in "decisions" is private. Rename one of them, then share the folder again.',
    },
    {
      gave: "the note, when the folder is private",
      effect: "note-now-private",
      text: 'The note "mock-layer" is now private, because the folder "mock-layer" kept its private level in "decisions". Rename one of them, then share the note again.',
    },
  ] as const) {
    it(`says which one gave way when a restored note meets a folder of its name: ${gave}`, async () => {
      await renderSidebar({ showing: "mock-layer" });
      await transport.notes.delete("note-002");
      const restore = transport.notes.restore;
      vi.spyOn(transport.notes, "restore").mockImplementation(async (id) => ({
        ...(await restore(id)),
        narrowed: [{ path: "decisions/mock-layer", effect }],
      }));
      refetchNotes();

      fireEvent.click(await screen.findByTestId("trash-toggle"));
      fireEvent.click(await screen.findByRole("button", { name: /Restore mock-layer/i }));

      expect(await screen.findByTestId("toast")).toHaveTextContent(text);
      vi.restoreAllMocks();
    });
  }

  it("says nothing when a restore has nothing to hold", async () => {
    await renderSidebar({ showing: "mock-layer" });
    await transport.notes.delete("note-002");
    refetchNotes();

    fireEvent.click(await screen.findByTestId("trash-toggle"));
    fireEvent.click(await screen.findByRole("button", { name: /Restore mock-layer/i }));

    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.deleted_at ?? null).toBeNull();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByTestId("toast")).toBeNull();
  });

  it("dragging a note to Unfiled unfiles it and keeps its name, and it can come back", async () => {
    await transport.notes.createNote({ body: "x" });
    applyExpandedFolders(new Set(["decisions", "Unfiled"]));
    await renderSidebar({ showing: "mock-layer" });

    fireEvent.dragStart(rowButton("mock-layer"));
    fireEvent.dragOver(rowButton("Unfiled"));
    fireEvent.drop(rowButton("Unfiled"));

    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.path).toBeNull();
    });
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
    expect(await transport.folders.dirs.list()).not.toContainEqual(
      expect.objectContaining({ folder_path: "Unfiled" }),
    );

    fireEvent.dragStart(rowButton("mock-layer"));
    fireEvent.dragOver(rowButton("captures"));
    fireEvent.drop(rowButton("captures"));

    await waitFor(async () => {
      const n = (await transport.notes.list()).find((x) => x.note_id === "note-002");
      expect(n?.path).toBe("captures/mock-layer");
    });
  });

  it("says so when unfiling takes a note back from agents", async () => {
    await transport.notes.createNote({ body: "x" });
    await transport.folders.settings.set("decisions", "shared");
    applyExpandedFolders(new Set(["decisions"]));
    await renderSidebar({ showing: "mock-layer" });

    fireEvent.dragStart(rowButton("mock-layer"));
    fireEvent.dragOver(rowButton("Unfiled"));
    fireEvent.drop(rowButton("Unfiled"));

    expect(await screen.findByTestId("toast")).toHaveTextContent(
      /"mock-layer" is now private, because "Unfiled" is private\./,
    );
  });

  it("refuses a folder dropped on Unfiled", async () => {
    await transport.notes.createNote({ body: "x" });
    await renderSidebar({ showing: "captures" });

    fireEvent.dragStart(rowButton("captures"));
    fireEvent.dragOver(rowButton("Unfiled"));
    fireEvent.drop(rowButton("Unfiled"));

    expect(await screen.findByText(/Only notes can go in "Unfiled"/)).toBeInTheDocument();
    expect(rowButton("captures")).toBeInTheDocument();
  });

  it("offers no agent access on Unfiled, which no rule can cover", async () => {
    await transport.notes.createNote({ body: "x" });
    await renderSidebar({ showing: "Unfiled" });
    const row = rowButton("Unfiled");
    fireEvent.contextMenu(row);
    await screen.findByRole("menu");
    for (const name of [/Agent access/, /Move to…/, /Make a copy/, /Copy path/, /Move to trash/]) {
      expect(screen.queryByRole("menuitem", { name })).toBeNull();
    }
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(row).toHaveAttribute("draggable", "false");
    fireEvent.keyDown(document, { key: "Escape" });

    fireEvent.contextMenu(rowButton("captures"));
    for (const name of [/Agent access/, /Move to…/, /Make a copy/, /Copy path/, /Move to trash/]) {
      expect(await screen.findByRole("menuitem", { name })).toBeInTheDocument();
    }
    expect(rowButton("captures")).toHaveAttribute("draggable", "true");
  });

  it("puts a folder back, open as it was, when its move fails", async () => {
    applyExpandedFolders(new Set(["decisions"]));
    const move = vi
      .spyOn(transport.folders.dirs, "move")
      .mockRejectedValueOnce(new Error("offline"));
    await renderSidebar({ showing: "mock-layer" });

    fireEvent.dragStart(rowButton("decisions"));
    fireEvent.dragOver(rowButton("captures"));
    fireEvent.drop(rowButton("captures"));

    await waitFor(() => expect(move).toHaveBeenCalled());
    // Back at the top level, still open.
    // A folder row's group holds its children; captures' no longer holds it.
    const capturesGroup = () => rowButton("captures").parentElement?.parentElement;
    await waitFor(() => expect(capturesGroup()?.contains(rowButton("decisions"))).toBe(false));
    expect(rowButton("decisions")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
  });

  it("does not offer a folder its own subtree as a destination", async () => {
    await transport.folders.dirs.create("decisions/sub");

    await renderSidebar({ showing: "decisions" });

    await chooseRowMenu("decisions", "Move to…");

    await waitFor(() => expect(screen.getByTestId("move-to-query")).toBeInTheDocument());
    // A folder moved inside itself would contain its own parent, so neither it
    // nor its descendants are offered at all -- better than offering a choice
    // that then refuses.
    expect(screen.queryByTestId("move-to-option-decisions")).not.toBeInTheDocument();
    expect(screen.queryByTestId("move-to-option-decisions/sub")).not.toBeInTheDocument();
    expect(screen.getByTestId("move-to-option-captures")).toBeInTheDocument();
  });

  it("bookmarks a note, lists it, and removes it again", async () => {
    await renderSidebar({ showing: "mock-layer" });
    expect(screen.queryByTestId("bookmarks-section")).not.toBeInTheDocument();

    await chooseRowMenu("mock-layer", "Bookmark");

    await waitFor(() => expect(screen.getByTestId("bookmarks-section")).toBeInTheDocument());
    expect(screen.getByTestId("bookmark-note:note-002")).toBeInTheDocument();

    // Remove from the row itself, and the empty section disappears rather than
    // leaving a labelled void.
    fireEvent.click(screen.getByRole("button", { name: /Remove bookmark mock-layer/i }));
    await waitFor(() => expect(screen.queryByTestId("bookmarks-section")).not.toBeInTheDocument());
  });

  it("searches one folder by opening the palette narrowed to it", async () => {
    const ui = createWorkspaceUi();
    const opened: Array<string | null | undefined> = [];
    await renderSidebar({
      showing: "captures",
      ui: { ...ui, openPalette: (scope) => opened.push(scope) },
    });

    await chooseRowMenu("captures", "Search in folder");

    expect(opened).toEqual(["captures"]);
  });

  it("keeps the tree as it was when a folder or rules refetch fails", async () => {
    store.folders.set("kept-empty", { folder_path: "kept-empty", deleted_at: null });
    await transport.folders.settings.set("decisions", "trusted");
    const uncaught: unknown[] = [];
    const onRejection = (reason: unknown) => uncaught.push(reason);
    const onError = (e: ErrorEvent) => uncaught.push(e.error);
    process.on("unhandledRejection", onRejection);
    window.addEventListener("error", onError);
    try {
      await renderSidebar({ showing: "kept-empty" });
      await waitFor(() =>
        expect(screen.getByRole("img", { name: "Trusted, set here" })).toBeInTheDocument(),
      );

      const dirs = vi.spyOn(transport.folders.dirs, "list").mockRejectedValue(new Error("502"));
      const rules = vi
        .spyOn(transport.folders.settings, "list")
        .mockRejectedValue(new Error("502"));
      publish({ type: "resync" });
      await waitFor(() => {
        expect(dirs).toHaveBeenCalled();
        expect(rules).toHaveBeenCalled();
      });
      await new Promise((r) => setTimeout(r, 20));

      expect(screen.getByText("kept-empty")).toBeInTheDocument();
      expect(screen.getByRole("img", { name: "Trusted, set here" })).toBeInTheDocument();
      expect(uncaught).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
      window.removeEventListener("error", onError);
      vi.restoreAllMocks();
    }
  });

  /**
   * A failed first load leaves the list empty because nothing is known, not
   * because there is nothing. Saying "No notes yet" invites an import that
   * would copy the whole vault a second time.
   */
  it("says the notes did not load, not that there are none, and tries again", async () => {
    store.folders.clear();
    const list = vi.spyOn(transport.notes, "list").mockRejectedValueOnce(new Error("502"));
    try {
      await renderSidebar();
      await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      expect(await screen.findByText(/could not load your notes/i)).toBeInTheDocument();
      expect(screen.queryByText("No notes yet")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument());
      expect(screen.queryByText(/could not load your notes/i)).toBeNull();
      expect(screen.queryByText("No notes yet")).toBeNull();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("lets the palette open the move dialog for a note", async () => {
    const ui = createWorkspaceUi();
    await renderSidebar({ showing: "mock-layer", ui });
    const actions = ui.explorerActions();
    if (!actions) throw new Error("explorer did not register its actions");

    actions.moveNote("note-002");
    await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
  });
});

describe("Sidebar — folder expansion default + persistence", () => {
  beforeEach(async () => {
    sessionStore.signOut();
    seed();
    _resetNotesStoreForTests();
    // This suite exercises the cold default: no persisted open set.
    await unlockForTest();
    applyExpandedFolders(new Set());
  });

  function persistedOpen(): ReadonlyArray<string> {
    return getExpandedFolders();
  }

  it("opens with every folder collapsed (the calm default)", async () => {
    await renderSidebar({ showing: "decisions" });
    // The folders render; their leaves stay hidden until opened.
    expect(screen.getByText("captures")).toBeInTheDocument();
    expect(screen.queryByText("mock-layer")).toBeNull();
    expect(screen.queryByText("2026-05-16")).toBeNull();
  });

  it("opening a folder persists it; the set survives a fresh render", async () => {
    const { unmount } = await renderSidebar({ showing: "decisions" });
    expect(persistedOpen()).toEqual([]);

    fireEvent.click(screen.getByText("decisions"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());
    expect(persistedOpen()).toEqual(["decisions"]);

    // A fresh mount (an app relaunch) restores the open folder.
    unmount();
    await renderSidebar({ showing: "mock-layer" });
    // The other folders stay collapsed.
    expect(screen.queryByText("2026-05-16")).toBeNull();
  });

  it("opening a note reveals its folder chain (launch never hides where you are)", async () => {
    // Route straight at a note the way a restored session does.
    await renderSidebar({ at: "/notes/note-002", showing: "mock-layer" });
    // The revealed chain was persisted too.
    expect(persistedOpen()).toContain("decisions");
  });
});

/**
 * Per-note sharing and trust.
 *
 * The folder-level versions of these are covered above; what is new here is
 * that a single note is now a thing a rule can be attached to, and the two
 * cases a user actually hits are the two directions: getting one note out of a
 * private folder, and holding one note back inside a shared one.
 */
describe("Sidebar per-note access", () => {
  it("shares one note without sharing its folder, and marks only that row", async () => {
    await renderSidebar({ showing: "mock-layer" });

    await chooseLevel("mock-layer", /^Shared$/);

    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        // A file rule, so it reaches this note and nothing else.
        { folder_path: "decisions/mock-layer", access: "shared", kind: "file" },
      ]),
    );
    await waitFor(() =>
      expect(screen.getAllByRole("img", { name: "Shared, set here" })).toHaveLength(1),
    );
  });

  it("holds one note back inside a shared folder, and the exception is visible", async () => {
    await transport.folders.settings.set("decisions", "shared");
    await renderSidebar({ showing: "mock-layer" });

    await chooseLevel("mock-layer", /^Private$/);

    await waitFor(async () => {
      const own = (await transport.folders.settings.list()).find(
        (s) => s.folder_path === "decisions/mock-layer",
      );
      expect(own).toEqual({ folder_path: "decisions/mock-layer", access: "private", kind: "file" });
    });
    // Private is normally unmarked, but an exception inside a shared parent
    // always shows.
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Private, set here" })).toBeInTheDocument(),
    );
  });

  it("marks what a note inherits, dimmed, so it never looks private", async () => {
    await transport.folders.settings.set("decisions", "shared");
    await renderSidebar({ showing: "mock-layer" });
    const inherited = await screen.findByRole("img", {
      name: /^Shared, inherited, from decisions$/,
    });
    expect(inherited).toHaveAttribute("data-inherited");
    // Spoken after the name, and the icon before it is dimmed.
    const row = inherited.closest("button") as HTMLElement;
    const name = within(row).getByText("mock-layer");
    expect(name.compareDocumentPosition(inherited) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.querySelector("svg")?.getAttribute("class")).toContain("text-fg-tertiary");
  });

  it("trusts a single note", async () => {
    await renderSidebar({ showing: "mock-layer" });

    await chooseLevel("mock-layer", /^Trusted$/);

    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        { folder_path: "decisions/mock-layer", access: "trusted", kind: "file" },
      ]),
    );
    await waitFor(() =>
      expect(screen.getByRole("img", { name: "Trusted, set here" })).toBeInTheDocument(),
    );
  });
});

describe("Sidebar Unfiled", () => {
  it("makes a note with no folder from the Unfiled bucket", async () => {
    const seeded = store.notes.get("note-001");
    if (!seeded) throw new Error("seed changed");
    store.notes.set("note-loose", { ...seeded, note_id: "note-loose", path: null });
    const create = vi.spyOn(transport.notes, "createNote");
    await renderSidebar({ at: "/notes/note-001" });
    fireEvent.click(await screen.findByRole("button", { name: "New in Unfiled" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New note" }));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]?.[0].path).toBeUndefined();
    vi.restoreAllMocks();
  });

  it("marks a note it makes as new, so its title takes focus", async () => {
    const seeded = store.notes.get("note-001");
    if (!seeded) throw new Error("seed changed");
    store.notes.set("note-loose", { ...seeded, note_id: "note-loose", path: null });
    const { history } = await renderSidebar();
    fireEvent.click(await screen.findByRole("button", { name: "New in Unfiled" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New note" }));
    await waitFor(() => expect(history.get()).toMatch(/^\/notes\//));
    const id = history.get().slice("/notes/".length);
    expect(takeNewNote(id)).toBe(true);
  });
});

describe("Sidebar Make a copy", () => {
  /** Choose "Make a copy" on a row, then wait for the copy to show. */
  async function copyRow(rowText: string, copyName: string) {
    await chooseRowMenu(rowText, "Make a copy");
    await waitFor(() => expect(screen.getByText(copyName)).toBeInTheDocument());
  }

  it("names a second copy of a note 'copy 2', not the first copy's name", async () => {
    await renderSidebar({ showing: "mock-layer" });

    await copyRow("mock-layer", "mock-layer copy");
    await copyRow("mock-layer", "mock-layer copy 2");

    const paths = (await transport.notes.list()).map((n) => n.path).filter((p) => p !== null);
    expect(paths.filter((p) => p.startsWith("decisions/mock-layer")).sort()).toEqual([
      "decisions/mock-layer",
      "decisions/mock-layer copy",
      "decisions/mock-layer copy 2",
    ]);
  });

  it("names a second copy of a folder 'copy 2', and copies its notes into it", async () => {
    await renderSidebar({ showing: "decisions" });

    await copyRow("decisions", "decisions copy");
    await copyRow("decisions", "decisions copy 2");

    expect(screen.queryByText(/Couldn't copy the folder/)).not.toBeInTheDocument();
    const paths = (await transport.notes.list()).map((n) => n.path);
    expect(paths).toContain("decisions copy/mock-layer");
    expect(paths).toContain("decisions copy 2/mock-layer");
  });

  /**
   * A copy's name must miss every folder the vault knows: a trashed one
   * (restoring it would land on the copy), an empty one (only its marker
   * names it), and one no marker declares (only its notes name it).
   */
  it.each([
    ["a trashed folder", () => markFolder("decisions copy", "2026-01-01T00:00:00Z")],
    ["an empty folder", () => markFolder("decisions copy", null)],
    ["a folder only its notes name", () => noteAt("decisions copy/loose")],
  ])("skips a name %s already holds", async (_label, holdName) => {
    holdName();
    await renderSidebar({ showing: "mock-layer" });

    await copyRow("decisions", "decisions copy 2");

    expect(screen.queryByText(/Couldn't copy the folder/)).not.toBeInTheDocument();
    expect((await transport.notes.list()).map((n) => n.path)).toContain(
      "decisions copy 2/mock-layer",
    );
  });
});

/** Declare a folder in the fake vault, trashed when `deletedAt` is set. */
function markFolder(folderPath: string, deletedAt: string | null) {
  store.folders.set(folderPath, { folder_path: folderPath, deleted_at: deletedAt });
}

/** Put a live note at `path` in the fake vault, with no folder marker. */
function noteAt(path: string) {
  const seeded = store.notes.get("note-001");
  if (!seeded) throw new Error("seed changed");
  store.notes.set(`note-at-${path}`, { ...seeded, note_id: `note-at-${path}`, path });
}

/** Thirty notes in a declared folder "archive": over the share threshold. */
async function seedLargeFolder() {
  await transport.folders.dirs.create("archive");
  const seeded = store.notes.get("note-001");
  if (!seeded) throw new Error("seed changed");
  for (let i = 0; i < 30; i++) {
    store.notes.set(`note-archive-${i}`, {
      ...seeded,
      note_id: `note-archive-${i}`,
      path: `archive/n${i}`,
    });
  }
}

describe("Sidebar sharing a folder whose notes did not load", () => {
  it("asks before opening a large folder when its notes are listed", async () => {
    await seedLargeFolder();
    const set = vi.spyOn(transport.folders.settings, "set");
    await renderSidebar({ showing: "archive" });

    await chooseLevel("archive", /^Shared$/);

    expect(await screen.findByRole("dialog")).toHaveTextContent(/30 notes in this folder/);
    expect(set).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  /**
   * The confirmation for 25 or more notes counts the folder's notes from the explorer's
   * list. With that list failed the count reads 0, and 0 is under the
   * threshold, so a folder of any size used to open to agents with no
   * question asked.
   */
  it("does not open the folder to agents without asking", async () => {
    await seedLargeFolder();
    vi.spyOn(transport.notes, "list").mockRejectedValue(new Error("502"));
    const set = vi.spyOn(transport.folders.settings, "set");
    await renderSidebar({ showing: "archive" });

    await chooseLevel("archive", /^Shared$/);

    await waitFor(() =>
      expect(screen.getByText(/could not count the notes in this folder/i)).toBeInTheDocument(),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(set).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  /**
   * A refetch after a failed first list (a realtime event, or any
   * refetchNotes call) puts the resource in "refreshing" with no list ever
   * landed. That alone must not count as listed, so the refetch here never
   * settles: the choice is made while it is still in flight.
   */
  it("still refuses while a refetch after a failed list is in flight", async () => {
    await seedLargeFolder();
    const list = vi.spyOn(transport.notes, "list").mockRejectedValueOnce(new Error("502"));
    const set = vi.spyOn(transport.folders.settings, "set");
    await renderSidebar({ showing: "archive" });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    list.mockReturnValue(new Promise(() => {}));
    refetchNotes();
    expect(list).toHaveBeenCalledTimes(2);

    await chooseLevel("archive", /^Shared$/);

    await waitFor(() =>
      expect(screen.getByText(/could not count the notes in this folder/i)).toBeInTheDocument(),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(set).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  /** A refetch after a list that landed keeps that list: still listed. */
  it("still counts the notes while a refetch after a good list is in flight", async () => {
    await seedLargeFolder();
    const list = vi.spyOn(transport.notes, "list");
    const set = vi.spyOn(transport.folders.settings, "set");
    await renderSidebar({ showing: "mock-layer" });
    list.mockReturnValue(new Promise(() => {}));
    refetchNotes();

    await chooseLevel("archive", /^Shared$/);

    expect(await screen.findByRole("dialog")).toHaveTextContent(/30 notes in this folder/);
    expect(screen.queryByText(/could not count the notes/i)).not.toBeInTheDocument();
    expect(set).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
