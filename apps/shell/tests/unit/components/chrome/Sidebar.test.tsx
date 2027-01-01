/**
 * The note explorer as a person uses it: the folder tree, its menus, making,
 * renaming, moving and trashing notes and folders, the trash bin, and agent
 * access. The naming, clash and path rules behind those writes are tested on
 * the writes themselves, in `explorer-actions.test.ts`.
 */

import { Route } from "@solidjs/router";
import { fireEvent, screen, waitFor, within } from "@solidjs/testing-library";
import { createResource, createRoot, ErrorBoundary, Suspense } from "solid-js";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  onTestFinished,
  vi,
} from "vitest";
import { Sidebar } from "@/components/chrome/Sidebar";
import type { FolderSetting, RuleKind } from "@/lib/api/types";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { takeNewNote } from "@/lib/notes/new-note";
import { _resetNotesStoreForTests, createNotesStore, refetchNotes } from "@/lib/notes/store";
import { publish } from "@/lib/realtime/bus";
import { WORKSPACE_HOME } from "@/lib/routes";
import { sessionStore } from "@/lib/session";
import { applyBookmarks, applyExpandedFolders, getExpandedFolders } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { renderRouted, renderRoutes } from "../../../support/router";
import { lockForTest, unlockForTest } from "../../../support/unlock";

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
  vi.restoreAllMocks();
  sessionStore.signOut();
  lockForTest();
});

/* ─── Helpers ─── */

/** The button of the row showing `label`. */
function rowButton(label: string): HTMLButtonElement {
  return screen.getByText(label).closest("button") as HTMLButtonElement;
}

/** The tree's folder row for `name`, where a note or bookmark shares the name. */
function folderRow(name: string): HTMLButtonElement {
  const row = screen
    .getAllByText(name)
    .map((el) => el.closest("button"))
    .find((b) => b?.hasAttribute("aria-expanded"));
  if (!row) throw new Error(`no folder row ${name}`);
  return row;
}

/** Render the explorer at `at` (the welcome page unless given); with `showing`, wait for that row. */
async function renderSidebar({ at = "/welcome", showing }: { at?: string; showing?: string } = {}) {
  const view = renderRouted(() => <Sidebar />, at);
  if (showing !== undefined) await screen.findByText(showing);
  return view;
}

/** Right-click a row and choose `item` from its menu. */
async function chooseRowMenu(row: string, item: string | RegExp) {
  fireEvent.contextMenu(rowButton(row), { clientX: 100, clientY: 100 });
  fireEvent.click(await screen.findByRole("menuitem", { name: item }));
}

/** Rename a row through its menu, typing `value` and pressing Enter. */
async function renameRow(row: string, value: string) {
  await chooseRowMenu(row, "Rename");
  const input = await screen.findByRole("textbox", { name: "Rename" });
  fireEvent.input(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
  return input;
}

/** Open a row's Agent access level menu: the row menu, then its one entry. */
async function openAccessMenu(rowText: string) {
  await chooseRowMenu(rowText, /^Agent access/);
  await screen.findByRole("menuitemradio", { name: "Trusted" });
}

/** Choose a level for a row through the explorer's menus. */
async function chooseLevel(rowText: string, level: RegExp) {
  await openAccessMenu(rowText);
  fireEvent.click(screen.getByRole("menuitemradio", { name: level }));
}

/** Choose a destination in the open Move to… picker. */
async function pickDestination(name: string) {
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name }));
}

/** Drag one row onto another. */
function drag(from: HTMLElement, to: HTMLElement) {
  fireEvent.dragStart(from);
  fireEvent.dragOver(to);
  fireEvent.drop(to);
}

/** Put seeded notes in the trash. */
function trash(...ids: string[]) {
  for (const id of ids) {
    const n = store.notes.get(id);
    if (!n) throw new Error("seed changed");
    store.notes.set(id, { ...n, deleted_at: "2026-06-20T00:00:00Z" });
  }
}

/** A note with no folder, so the explorer shows Unfiled. */
function looseNote() {
  const seeded = store.notes.get("note-001");
  if (!seeded) throw new Error("seed changed");
  store.notes.set("note-loose", { ...seeded, note_id: "note-loose", path: null });
}

/** Give note-001 a frontmatter link. */
function linkFromNote001(link: string) {
  const ref = store.notes.get("note-001");
  if (!ref) throw new Error("seed changed");
  ref.frontmatter = { project: link };
}

/** Give note-001 a link in its text. */
function textFromNote001(body: string) {
  const ref = store.notes.get("note-001");
  if (!ref) throw new Error("seed changed");
  ref.body = body;
}

/** The notes as the explorer's store shows them, overlays included. */
function notesView() {
  const view = createRoot(() => createNotesStore());
  return (id: string) => view.allNotes().find((n) => n.note_id === id);
}

/** A write held until `release` is called. */
function gate() {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => {
    release = r;
  });
  return { held, release };
}

/** Render, open the bin, and spy on both purges (calls go through). */
async function openBin(waitForRow: string) {
  const notePurge = vi.spyOn(transport.notes, "purge");
  const folderPurge = vi.spyOn(transport.folders.dirs, "purge");
  await renderSidebar();
  fireEvent.click(await screen.findByRole("button", { name: "Trash" }, { timeout: 3000 }));
  await screen.findByText(waitForRow);
  return { notePurge, folderPurge };
}

/** What the vault still holds in the trash. */
async function trashedInVault() {
  const notes = (await transport.notes.list({ include_deleted: true })).filter(
    (n) => n.deleted_at !== null,
  );
  const folders = (await transport.folders.dirs.list({ include_deleted: true })).filter(
    (f) => f.deleted_at !== null,
  );
  return { notes: notes.map((n) => n.note_id), folders: folders.map((f) => f.folder_path) };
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

const nothing = async () => {};

/* ─── The tree ─── */

describe("Sidebar tree", () => {
  it("shows the real folder tree, with no pivot or type filter", async () => {
    await renderSidebar({ showing: "decisions" });
    expect(screen.getByText("captures")).toBeInTheDocument();
    expect(screen.getByText("projects")).toBeInTheDocument();
    // Folders seeded open: leaves are visible without a click.
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
    expect(screen.getByText("2026-05-16")).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Project" })).toBeNull();
    expect(screen.queryByLabelText("Filter by type")).toBeNull();
  });

  it("opens a note on click and marks its row as the one open", async () => {
    const { history } = await renderSidebar({ showing: "mock-layer" });
    expect(rowButton("mock-layer")).not.toHaveAttribute("data-active");
    fireEvent.click(screen.getByText("mock-layer"));
    await waitFor(() => expect(history.get()).toBe("/notes/note-002"));
    await waitFor(() => expect(rowButton("mock-layer").getAttribute("data-active")).toBe(""));
  });

  it("opens a note's history from its menu", async () => {
    const { history } = await renderSidebar({ showing: "mock-layer" });
    await chooseRowMenu("mock-layer", "History");
    await waitFor(() => expect(history.get()).toBe("/notes/note-002?history=1"));
  });

  it("opens a row's menu from the keyboard with Shift+F10", async () => {
    await renderSidebar({ showing: "mock-layer" });
    const btn = rowButton("mock-layer");
    btn.focus();
    fireEvent.keyDown(btn, { key: "F10", shiftKey: true });
    await screen.findByRole("menu");
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
  });

  it("bookmarks a note, lists it, and removes it again", async () => {
    await renderSidebar({ showing: "mock-layer" });
    expect(screen.queryByTestId("bookmarks-section")).not.toBeInTheDocument();

    await chooseRowMenu("mock-layer", "Bookmark");

    await waitFor(() => expect(screen.getByTestId("bookmarks-section")).toBeInTheDocument());
    expect(screen.getByTestId("bookmark-note:note-002")).toBeInTheDocument();
    // Removed from the row itself, the empty section goes rather than
    // leaving a labelled void.
    fireEvent.click(screen.getByRole("button", { name: "Remove bookmark mock-layer" }));
    await waitFor(() => expect(screen.queryByTestId("bookmarks-section")).not.toBeInTheDocument());
  });

  it("keeps the tree as it was when a folder or rules refetch fails", async () => {
    store.folders.set("kept-empty", { folder_path: "kept-empty", deleted_at: null });
    await transport.folders.settings.set("decisions", "trusted");
    const uncaught: unknown[] = [];
    const onRejection = (reason: unknown) => uncaught.push(reason);
    const onError = (e: ErrorEvent) => uncaught.push(e.error);
    process.on("unhandledRejection", onRejection);
    window.addEventListener("error", onError);
    onTestFinished(() => {
      process.off("unhandledRejection", onRejection);
      window.removeEventListener("error", onError);
    });
    await renderSidebar({ showing: "kept-empty" });
    await screen.findByRole("img", { name: "Trusted, set here" });

    const dirs = vi.spyOn(transport.folders.dirs, "list").mockRejectedValue(new Error("502"));
    const rules = vi.spyOn(transport.folders.settings, "list").mockRejectedValue(new Error("502"));
    publish({ type: "resync" });
    await waitFor(() => {
      expect(dirs).toHaveBeenCalled();
      expect(rules).toHaveBeenCalled();
    });
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.getByText("kept-empty")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Trusted, set here" })).toBeInTheDocument();
    expect(uncaught).toEqual([]);
  });

  /**
   * A failed first load leaves the list empty because nothing is known, not
   * because there is nothing. Saying "No notes yet" invites an import that
   * would copy the whole vault a second time.
   */
  it("says the notes did not load, not that there are none, and tries again", async () => {
    store.folders.clear();
    const list = vi.spyOn(transport.notes, "list").mockRejectedValueOnce(new Error("502"));
    await renderSidebar();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/could not load your notes/i)).toBeInTheDocument();
    expect(screen.queryByText("No notes yet")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument());
    expect(screen.queryByText(/could not load your notes/i)).toBeNull();
    expect(screen.queryByText("No notes yet")).toBeNull();
  });
});

describe("Sidebar open folders", () => {
  // The cold default: no persisted open set.
  beforeEach(() => applyExpandedFolders(new Set()));

  it("starts with every folder closed, and remembers one opened across a fresh render", async () => {
    const { unmount } = await renderSidebar({ showing: "decisions" });
    expect(screen.getByText("captures")).toBeInTheDocument();
    expect(screen.queryByText("mock-layer")).toBeNull();
    expect(screen.queryByText("2026-05-16")).toBeNull();
    expect(getExpandedFolders()).toEqual([]);

    fireEvent.click(screen.getByText("decisions"));
    await waitFor(() => expect(screen.getByText("mock-layer")).toBeInTheDocument());
    expect(getExpandedFolders()).toEqual(["decisions"]);

    // A fresh mount (an app relaunch) opens that folder again, and only it.
    unmount();
    await renderSidebar({ showing: "mock-layer" });
    expect(screen.queryByText("2026-05-16")).toBeNull();

    // Closing it hides its notes again.
    fireEvent.click(screen.getByText("decisions"));
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    expect(getExpandedFolders()).toEqual([]);
  });

  it.each([
    { where: "in a folder", id: "note-002", name: "mock-layer", folder: "decisions" },
    // A first note, made with no folder, lands in Unfiled.
    { where: "with no folder", id: "note-loose", name: "loose idea", folder: "Unfiled" },
  ])("opens the folders above the open note $where, and remembers them", async ({
    id,
    name,
    folder,
  }) => {
    applyExpandedFolders(new Set());
    const loose = store.notes.get("note-001");
    if (!loose) throw new Error("seed changed");
    store.notes.set("note-loose", {
      ...loose,
      note_id: "note-loose",
      path: null,
      unfiled_name: name,
    });
    // Routed straight at a note, the way a restored session is.
    await renderSidebar({ at: `/notes/${id}`, showing: folder });
    expect(await screen.findByText(name)).toBeInTheDocument();
    expect(getExpandedFolders()).toContain(folder);
  });
});

/* ─── Menus ─── */

describe("Sidebar menus", () => {
  it.each<[string, string, ReadonlyArray<string | RegExp>, ReadonlyArray<RegExp>, string]>([
    [
      "a folder",
      "decisions",
      [
        "New note",
        "New folder",
        "Rename",
        /^Move to…/,
        /^Make a copy/,
        /^Copy path/,
        /^Agent access/,
        "Move to trash",
      ],
      [],
      "true",
    ],
    // One "Agent access" entry, never separate share and trust switches.
    ["a note", "mock-layer", ["New note", "Rename"], [/shar/i, /trust/i], "true"],
    // No rule can cover Unfiled, and it has no path to move, copy or trash.
    [
      "Unfiled",
      "Unfiled",
      ["Rename"],
      [/Agent access/, /Move to…/, /Make a copy/, /Copy path/, /Move to trash/],
      "false",
    ],
  ])("offers on %s only what it can do", async (_, row, offers, lacks, draggable) => {
    looseNote();
    await renderSidebar({ showing: "Unfiled" });

    fireEvent.contextMenu(rowButton(row), { clientX: 50, clientY: 50 });
    await screen.findByRole("menu");

    for (const name of offers) {
      expect(screen.getByRole("menuitem", { name })).toBeInTheDocument();
    }
    for (const name of lacks) expect(screen.queryByRole("menuitem", { name })).toBeNull();
    expect(rowButton(row)).toHaveAttribute("draggable", draggable);
  });
});

/* ─── Making notes and folders ─── */

describe("Sidebar new notes and folders", () => {
  it.each<[string, () => Promise<void>, ReadonlyArray<string | undefined>]>([
    [
      "a folder's menu, inside it, numbering the next",
      () => chooseRowMenu("decisions", "New note"),
      ["decisions/untitled", "decisions/untitled 2"],
    ],
    [
      "a note's menu, beside it, numbering the next",
      () => chooseRowMenu("mock-layer", "New note"),
      ["decisions/untitled", "decisions/untitled 2"],
    ],
    [
      "the create button, at the top level",
      async () => {
        fireEvent.click(screen.getByRole("button", { name: "Create" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "New note" }));
      },
      [undefined],
    ],
    [
      "Unfiled's + button, with no folder",
      async () => {
        fireEvent.click(screen.getByRole("button", { name: "New in Unfiled" }));
        fireEvent.click(await screen.findByRole("menuitem", { name: "New note" }));
      },
      [undefined],
    ],
  ])("makes a new note from %s, and opens it as new", async (_, make, paths) => {
    looseNote();
    const create = vi.spyOn(transport.notes, "createNote");
    const { history } = await renderSidebar({ showing: "mock-layer" });

    for (const [i, path] of paths.entries()) {
      await make();
      await waitFor(() => expect(create).toHaveBeenCalledTimes(i + 1));
      const asked = create.mock.calls[i]?.[0];
      expect(asked?.path).toBe(path);
      // Where no rule covers it, it takes the default level; made at the top
      // level, it has a name to go to if the default would share it.
      expect(asked?.stampDefault).toBe(true);
      expect(asked?.topLevelName).toBe(path === undefined ? "untitled" : undefined);
      const { note_id } = await (create.mock.results[i]?.value as Promise<{ note_id: string }>);
      await waitFor(() => expect(history.get()).toBe(`/notes/${note_id}`));
      // Marked new, so its title takes focus.
      expect(takeNewNote(note_id)).toBe(true);
      if (path) await screen.findByText(path.slice(path.lastIndexOf("/") + 1));
    }
  });

  it("names a new folder inline: Escape makes nothing, Enter makes it at the default level", async () => {
    const prompt = vi.spyOn(window, "prompt");
    const create = vi.spyOn(transport.folders.dirs, "create");
    const before = (await transport.folders.dirs.list()).length;
    await renderSidebar({ showing: "mock-layer" });
    const nameBox = () => screen.queryByRole("textbox", { name: "New folder name" });

    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New folder" }));
    fireEvent.keyDown(await screen.findByRole("textbox", { name: "New folder name" }), {
      key: "Escape",
    });
    await waitFor(() => expect(nameBox()).toBeNull());
    expect(await transport.folders.dirs.list()).toHaveLength(before);

    // Right-clicking empty explorer space opens the same menu, at the top level.
    fireEvent.contextMenu(screen.getByRole("tree"), { clientX: 10, clientY: 200 });
    expect(await screen.findByRole("menuitem", { name: "New note" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "New folder" }));
    const input = await screen.findByRole("textbox", { name: "New folder name" });
    expect(input).toHaveValue("untitled");
    fireEvent.input(input, { target: { value: "from-inline" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(create).toHaveBeenCalledWith("from-inline", { stampDefault: true }));
    await waitFor(async () =>
      expect((await transport.folders.dirs.list()).map((f) => f.folder_path)).toContain(
        "from-inline",
      ),
    );
    expect(prompt).not.toHaveBeenCalled();
  });
});

/* ─── Renaming ─── */

describe("Sidebar rename", () => {
  it("renames a note from its menu: the box holds its name alone, and the row takes the new one", async () => {
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", "Rename");
    const input = await screen.findByRole("textbox", { name: "Rename" });
    expect(input).toHaveValue("mock-layer");
    fireEvent.input(input, { target: { value: "renamed-row" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(screen.getByText("renamed-row")).toBeInTheDocument());
    expect(screen.queryByText("mock-layer")).toBeNull();
  });

  it("refuses a / as it is typed into the rename box", async () => {
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", "Rename");
    const input = await screen.findByRole("textbox", { name: "Rename" });

    expect(fireEvent.keyDown(input, { key: "/" })).toBe(false); // the character never lands
    expect(screen.getByRole("alert")).toHaveTextContent(/can't contain/);
  });

  it.each<[string, () => Promise<unknown>, string, string, RegExp]>([
    ["a note", nothing, "mock-layer", "Plan #2", /used for links between notes/],
    [
      "a folder",
      () => transport.notes.createNote({ body: "", path: "Choices/mock-layer" }),
      "decisions",
      "choices",
      /already there/,
    ],
  ])("says why beside %s's rename box, which stays open, and writes nothing", async (_, given, row, name, why) => {
    await given();
    refetchNotes();
    await renderSidebar({ showing: row });

    const input = await renameRow(row, name);

    expect(await screen.findByRole("alert")).toHaveTextContent(why);
    expect(input).toBeInTheDocument();
    expect(store.notes.get("note-002")?.path).toBe("decisions/mock-layer");
  });

  it("renames a folder, taking its notes, open state and level with it", async () => {
    await transport.folders.settings.set("decisions", "shared");
    applyExpandedFolders(new Set(["decisions"]));
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("decisions", "Rename");
    const input = await screen.findByRole("textbox", { name: "Rename" });
    expect(input).toHaveValue("decisions");
    fireEvent.input(input, { target: { value: "choices" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(store.notes.get("note-002")?.path).toBe("choices/mock-layer"));
    await waitFor(() => expect(screen.queryByText("decisions")).toBeNull());
    expect(rowButton("choices")).toHaveAttribute("aria-expanded", "true");
    expect(await transport.folders.settings.list()).toEqual([
      { folder_path: "choices", access: "shared", kind: "folder" },
    ]);
  });

  it("keeps a folder's bookmark pointing at it through a rename", async () => {
    await transport.folders.dirs.create("decisions/inner");
    applyExpandedFolders(new Set());
    applyBookmarks([
      { kind: "folder", folderPath: "decisions" },
      { kind: "folder", folderPath: "decisions/inner" },
    ]);
    await renderSidebar();
    await waitFor(() =>
      expect(screen.getByTestId("bookmark-folder:decisions")).toBeInTheDocument(),
    );

    fireEvent.contextMenu(folderRow("decisions"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Rename" }));
    const input = await screen.findByRole("textbox", { name: "Rename" });
    fireEvent.input(input, { target: { value: "choices" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(screen.getByTestId("bookmark-folder:choices")).toBeInTheDocument());
    // Opening a nested folder's bookmark opens it and every folder above it.
    expect(folderRow("choices")).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(screen.getByTestId("bookmark-folder:choices/inner"));
    await waitFor(() => expect(folderRow("choices")).toHaveAttribute("aria-expanded", "true"));
    // An empty folder moves on screen once the write has landed.
    await waitFor(() => expect(folderRow("inner")).toHaveAttribute("aria-expanded", "true"));
  });

  it("files Unfiled's notes in a folder of the name it is given", async () => {
    const note = await transport.notes.createNote({ body: "x" });
    await renderSidebar({ showing: "Unfiled" });

    await renameRow("Unfiled", "Inbox");

    await waitFor(() => expect(store.notes.get(note.note_id)?.path).toMatch(/^Inbox\//));
    await waitFor(() => expect(screen.queryByText("Unfiled")).toBeNull());
    expect(rowButton("Inbox")).toHaveAttribute("aria-expanded", "true");
  });
});

/* ─── Moving ─── */

describe("Sidebar moves", () => {
  it.each([
    ["a folder", "captures", "captures/mock-layer"],
    ["the vault root", "Vault root", "mock-layer"],
  ])("moves a note through the picker to %s", async (_, destination, path) => {
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", "Move to…");
    await pickDestination(destination);

    await waitFor(() => expect(store.notes.get("note-002")?.path).toBe(path));
  });

  it("moves a folder and its notes through the picker, which offers nothing inside it", async () => {
    await transport.folders.dirs.create("decisions/sub");
    const extra = await transport.notes.createNote({ body: null });
    await transport.notes.updateMetadata(extra.note_id, { path: "decisions/child-note" });
    await renderSidebar({ showing: "decisions" });

    await chooseRowMenu("decisions", "Move to…");
    // A folder moved inside itself would contain its own parent, so neither it
    // nor its descendants are offered at all.
    const picker = await screen.findByRole("dialog");
    expect(within(picker).queryByRole("button", { name: /^decisions/ })).toBeNull();
    await pickDestination("captures");

    await waitFor(() => {
      expect(store.notes.get("note-002")?.path).toBe("captures/decisions/mock-layer");
      expect(store.notes.get(extra.note_id)?.path).toBe("captures/decisions/child-note");
    });
    const folders = (await transport.folders.dirs.list()).map((f) => f.folder_path);
    expect(folders).toContain("captures/decisions");
    expect(folders).not.toContain("decisions");
  });

  it.each([
    ["where it lands, opening the folder it was dropped on", false],
    ["back where it was when the move fails", true],
  ])("shows a dropped folder, open as it was, %s", async (_, fails) => {
    // "captures" closed, "decisions" open, as the user left them.
    applyExpandedFolders(new Set(["decisions"]));
    const move = vi.spyOn(transport.folders.dirs, "move");
    if (fails) move.mockRejectedValueOnce(new Error("offline"));
    await renderSidebar({ showing: "mock-layer" });

    drag(rowButton("decisions"), rowButton("captures"));

    await waitFor(() => expect(move).toHaveBeenCalled());
    // A folder row's group holds its children.
    const insideCaptures = () =>
      rowButton("captures").parentElement?.parentElement?.contains(rowButton("decisions"));
    await waitFor(() => expect(insideCaptures()).toBe(!fails));
    if (!fails) {
      await waitFor(() =>
        expect(store.notes.get("note-002")?.path).toBe("captures/decisions/mock-layer"),
      );
      expect(rowButton("captures")).toHaveAttribute("aria-expanded", "true");
    }
    expect(rowButton("decisions")).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
  });

  it("unfiles a note dragged to Unfiled, keeping its name, and files it again", async () => {
    await transport.notes.createNote({ body: "x" });
    applyExpandedFolders(new Set(["decisions", "Unfiled"]));
    await renderSidebar({ showing: "mock-layer" });

    drag(rowButton("mock-layer"), rowButton("Unfiled"));

    await waitFor(() => expect(store.notes.get("note-002")?.path).toBeNull());
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
    expect(await transport.folders.dirs.list()).not.toContainEqual(
      expect.objectContaining({ folder_path: "Unfiled" }),
    );

    drag(rowButton("mock-layer"), rowButton("captures"));

    await waitFor(() => expect(store.notes.get("note-002")?.path).toBe("captures/mock-layer"));
  });

  it("refuses a folder dropped on Unfiled, saying why and moving nothing", async () => {
    await transport.notes.createNote({ body: "x" });
    const move = vi.spyOn(transport.folders.dirs, "move");
    await renderSidebar({ showing: "captures" });

    drag(rowButton("captures"), rowButton("Unfiled"));

    expect(await screen.findByText(/Only notes can go in "Unfiled"/)).toBeInTheDocument();
    expect(move).not.toHaveBeenCalled();
    expect(rowButton("captures")).toBeInTheDocument();
    expect(await transport.folders.dirs.list()).toContainEqual(
      expect.objectContaining({ folder_path: "captures" }),
    );
  });

  it.each<[string, () => Promise<unknown>, () => [HTMLElement, HTMLElement], string | RegExp]>([
    [
      "a private folder stays private in a shared one",
      () => transport.folders.settings.set("captures", "shared"),
      () => [rowButton("decisions"), rowButton("captures")],
      /"decisions" stayed private\. It's now in "captures", which agents can read\./,
    ],
    [
      "a shared note beside a folder of its name goes private",
      async () => {
        await transport.folders.settings.set("captures", "shared");
        await transport.notes.createNote({ body: "", path: "decisions" });
        await transport.folders.settings.set("decisions", "shared", "file");
      },
      () => [folderRow("decisions"), rowButton("captures")],
      'The note "decisions" is now private, because the folder "decisions" kept its private level in "captures". Rename one of them, then share the note again.',
    ],
    [
      "unfiling takes a note back from agents",
      async () => {
        await transport.notes.createNote({ body: "x" });
        await transport.folders.settings.set("decisions", "shared");
      },
      () => [rowButton("mock-layer"), rowButton("Unfiled")],
      /"mock-layer" is now private, because "Unfiled" is private\./,
    ],
  ])("says so when %s", async (_, given, rows, text) => {
    await given();
    applyExpandedFolders(new Set(["decisions"]));
    await renderSidebar({ showing: "mock-layer" });

    drag(...rows());

    expect(await screen.findByRole("status")).toHaveTextContent(text);
  });

  it("shows a link to a note moved through the picker rewritten at once, and once written", async () => {
    linkFromNote001("[[decisions/mock-layer]]");
    await renderSidebar({ showing: "mock-layer" });
    // The write is held, so what the store shows is the overlay.
    const { held, release } = gate();
    const real = transport.notes.updateMetadata.bind(transport.notes);
    vi.spyOn(transport.notes, "updateMetadata").mockImplementation(async (id, patch) => {
      await held;
      return real(id, patch);
    });
    const note = notesView();

    await chooseRowMenu("mock-layer", "Move to…");
    await pickDestination("captures");

    await waitFor(() =>
      expect(note("note-001")?.frontmatter).toEqual({ project: "[[mock-layer]]" }),
    );
    release();
    await waitFor(() =>
      expect(store.notes.get("note-001")?.frontmatter).toEqual({ project: "[[mock-layer]]" }),
    );
  });

  it("overlays a folder move's links with the rules the write keeps", async () => {
    // "captures" agents can read. A note rule with no note under it yet sits
    // where mock-layer lands, so only the hold the move adds keeps it private.
    await transport.folders.settings.set("captures", "shared");
    await transport.folders.settings.set("captures/decisions/mock-layer", "shared", "file");
    // A second mock-layer, nearer by name, so only the path would reach note-002.
    await transport.notes.createNote({ body: "m", path: "projects/mock-layer" });
    linkFromNote001("[[decisions/mock-layer]]");
    const { held, release } = gate();
    onTestFinished(release);
    const real = transport.folders.dirs.move.bind(transport.folders.dirs);
    vi.spyOn(transport.folders.dirs, "move").mockImplementation(async (from, to) => {
      await held;
      return real(from, to);
    });
    await renderSidebar();
    await waitFor(() => expect(screen.getAllByText("mock-layer").length).toBe(2));
    const note = notesView();

    drag(rowButton("decisions"), rowButton("captures"));

    await waitFor(() => expect(note("note-002")?.path).toBe("captures/decisions/mock-layer"));
    expect(note("note-001")?.frontmatter).toEqual({ project: "[[decisions/mock-layer]]" });
  });

  it("shows what a folder move wrote once it lands, not what it overlaid", async () => {
    linkFromNote001("[[decisions/mock-layer]]");
    // The write lands, but writes something other than the overlay showed.
    const real = transport.folders.dirs.move.bind(transport.folders.dirs);
    const move = vi.spyOn(transport.folders.dirs, "move").mockImplementation(async (from, to) => {
      const out = await real(from, to);
      const written = store.notes.get("note-001");
      if (written) written.frontmatter = { project: "[[written]]" };
      return out;
    });
    await renderSidebar({ showing: "mock-layer" });
    const note = notesView();

    drag(rowButton("decisions"), rowButton("captures"));

    await waitFor(() => expect(move).toHaveBeenCalled());
    await waitFor(() => expect(note("note-001")?.frontmatter).toEqual({ project: "[[written]]" }));
    expect(note("note-002")?.path).toBe("captures/decisions/mock-layer");
  });
});

/* ─── Trash ─── */

describe("Sidebar trash", () => {
  it.each([
    ["a note, with no note open", "mock-layer", "/welcome", "/welcome", /Moved "mock-layer"/],
    ["a note, with another open", "mock-layer", "/notes/note-001", "/notes/note-001", /mock-layer/],
    // A live editor over a note in the trash would still take typing, and the
    // next save would target a deleted note. Home, not the public site.
    [
      "a note, leaving it open for the workspace",
      "mock-layer",
      "/notes/note-002",
      WORKSPACE_HOME,
      /mock-layer/,
    ],
    [
      "a folder, with its notes",
      "decisions",
      "/welcome",
      "/welcome",
      /Moved "decisions" and 1 note/,
    ],
  ])("moves %s to the trash in one click, and Undo brings it back", async (_, row, at, after, said) => {
    // Trashed on its own before: Undo brings back what this trash took, not it.
    const earlier = await transport.notes.createNote({ body: "x", path: "decisions/earlier" });
    await transport.notes.delete(earlier.note_id);
    const { history } = await renderSidebar({ at, showing: "mock-layer" });

    await chooseRowMenu(row, "Move to trash");

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    // In the trash, not deleted for good.
    expect(store.notes.get("note-002")?.deleted_at).toEqual(expect.any(String));
    await waitFor(() => expect(history.get()).toBe(after));

    const toast = (await screen.findByText(said)).closest("[role=status]") as HTMLElement;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await screen.findByText("mock-layer");
    expect(store.notes.get("note-002")?.deleted_at ?? null).toBeNull();
    expect(store.notes.get(earlier.note_id)?.deleted_at).toEqual(expect.any(String));
  });

  it("shows the bin after the open note went there from a folder in a folder", async () => {
    const made = await transport.notes.createNote({ body: "x", path: "decisions/deep/open" });
    await transport.notes.createNote({ body: "x", path: "decisions/deep/other" });
    applyExpandedFolders(new Set(["captures", "decisions", "projects", "decisions/deep"]));
    const list = transport.notes.list.bind(transport.notes);
    vi.spyOn(transport.notes, "list").mockImplementation(async (opts) => {
      await new Promise((resolve) => setTimeout(resolve));
      return list(opts);
    });
    // Leaving the note waits for the next page, as one not loaded yet does, and the
    // list without the note lands meanwhile.
    const home = gate();
    const Home = () => {
      const [ready] = createResource(() => home.held.then(() => "home"));
      return <p>{ready()}</p>;
    };
    const failed = vi.fn(() => "failed");
    renderRoutes(
      `/notes/${made.note_id}`,
      () => (
        <>
          <Route path="/notes/:id" component={() => <p>note</p>} />
          <Route path="*" component={Home} />
        </>
      ),
      (props) => (
        <ErrorBoundary fallback={failed}>
          <Suspense>
            <Sidebar />
            <Suspense>{props.children}</Suspense>
          </Suspense>
        </ErrorBoundary>
      ),
    );
    await screen.findByText("open");

    await chooseRowMenu("open", "Move to trash");
    await waitFor(() => expect(store.notes.get(made.note_id)?.deleted_at).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 50));
    home.release();
    await screen.findByText("home");
    fireEvent.click(screen.getByRole("button", { name: "Trash" }));

    expect(await screen.findByRole("button", { name: "Restore open" })).toBeInTheDocument();
    expect(failed).not.toHaveBeenCalled();
  });

  // The notes listed are the ones Referenced by lists: frontmatter and text
  // links. Text that could not be read is said, so the person decides.
  const textUnread = () =>
    vi.spyOn(transport.notes, "textsForLinks").mockRejectedValue(new Error("502"));
  const textPartlyRead = () =>
    vi
      .spyOn(transport.notes, "textsForLinks")
      .mockResolvedValue({ bodies: new Map(), complete: false });
  it.each<[string, string, () => void, ReadonlyArray<string>, boolean]>([
    [
      "a note, linked from frontmatter",
      "mock-layer",
      () => linkFromNote001("[\u005bmock-layer]]"),
      ["2026-05-16"],
      false,
    ],
    [
      "a note, linked from text",
      "mock-layer",
      () => textFromNote001("See [\u005bmock-layer]] first"),
      ["2026-05-16"],
      false,
    ],
    [
      "a folder, linked from frontmatter",
      "decisions",
      () => linkFromNote001("[\u005bmock-layer]]"),
      ["2026-05-16"],
      false,
    ],
    [
      "a folder, linked from text",
      "decisions",
      () => textFromNote001("[\u005bdecisions/mock-layer]]"),
      ["2026-05-16"],
      false,
    ],
    ["a note, when no text could be read", "mock-layer", textUnread, [], true],
    ["a folder, when some text could not be read", "decisions", textPartlyRead, [], true],
  ])("asks first, naming the notes that link in, before trashing %s", async (_, row, setUp, names, unread) => {
    setUp();
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu(row, "Move to trash");

    const dialog = await screen.findByRole("dialog");
    // Its title says what its button does.
    expect(dialog).toHaveAccessibleName(/^Move .+ to Trash\?$/);
    const listed = within(dialog).queryAllByRole("listitem");
    expect(listed.map((li) => li.textContent?.trim())).toEqual(names);
    expect(within(dialog).queryByText(/links in it were not checked/) !== null).toBe(unread);
    expect(store.notes.get("note-002")?.deleted_at).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Move to Trash/i }));
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
  });

  function holdDeletes(held: ReturnType<typeof gate>, fails = false) {
    const noteReal = transport.notes.delete.bind(transport.notes);
    const folderReal = transport.folders.dirs.delete.bind(transport.folders.dirs);
    const note = vi.spyOn(transport.notes, "delete").mockImplementation(noteReal);
    const folder = vi.spyOn(transport.folders.dirs, "delete").mockImplementation(folderReal);
    note.mockImplementationOnce(async (id) => {
      await held.held;
      if (fails) throw new Error("offline");
      return noteReal(id);
    });
    folder.mockImplementationOnce(async (path) => {
      await held.held;
      if (fails) throw new Error("offline");
      return folderReal(path);
    });
    return { calls: () => note.mock.calls.length + folder.mock.calls.length };
  }

  it.each([
    ["a note", "mock-layer"],
    ["a folder", "decisions"],
  ] as const)("keeps %s confirmation open until one delete settles", async (_, row) => {
    linkFromNote001("[[mock-layer]]");
    const held = gate();
    onTestFinished(held.release);
    const removes = holdDeletes(held);
    await renderSidebar({ showing: "mock-layer" });
    await chooseRowMenu(row, "Move to trash");
    const dialog = await screen.findByRole("dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash" }));

    const pending = await screen.findByRole("button", { name: "Moving to Trash…" });
    expect(pending).toBeDisabled();
    expect(dialog).toHaveAttribute("aria-busy", "true");
    expect(store.notes.get("note-002")?.deleted_at).toBeNull();
    fireEvent.click(pending);
    expect(removes.calls()).toBe(1);

    held.release();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
  });

  it.each([
    ["a note", "mock-layer"],
    ["a folder", "decisions"],
  ] as const)("leaves %s confirmation open after a failure, ready to retry", async (_, row) => {
    linkFromNote001("[[mock-layer]]");
    const held = gate();
    onTestFinished(held.release);
    const removes = holdDeletes(held, true);
    await renderSidebar({ showing: "mock-layer" });
    await chooseRowMenu(row, "Move to trash");
    const dialog = await screen.findByRole("dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
    await screen.findByRole("button", { name: "Moving to Trash…" });
    held.release();

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("offline");
    expect(store.notes.get("note-002")?.deleted_at).toBeNull();
    const retry = within(dialog).getByRole("button", { name: "Move to Trash" });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(removes.calls()).toBe(2);
  });

  it("closes a successful delete when an earlier write fails meanwhile", async () => {
    linkFromNote001("[[mock-layer]]");
    const copying = gate();
    onTestFinished(copying.release);
    const create = vi.spyOn(transport.notes, "createNote").mockImplementation(async () => {
      await copying.held;
      throw new Error("copy offline");
    });
    const held = gate();
    onTestFinished(held.release);
    const removes = holdDeletes(held);
    await renderSidebar({ showing: "mock-layer" });
    await chooseRowMenu("2026-05-16", "Make a copy");
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    await chooseRowMenu("mock-layer", "Move to trash");
    const dialog = await screen.findByRole("dialog");

    fireEvent.click(within(dialog).getByRole("button", { name: "Move to Trash" }));
    await screen.findByRole("button", { name: "Moving to Trash…" });
    copying.release();
    expect(await screen.findByText("copy offline")).toBeInTheDocument();
    held.release();

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(removes.calls()).toBe(1);
    expect(screen.getByText("copy offline")).toBeInTheDocument();
  });

  const directRows = [
    ["note", "mock-layer", 'Moving note "mock-layer" to Trash…'],
    ["folder", "decisions", 'Moving folder "decisions" to Trash…'],
  ] as const;

  it.each(
    directRows,
  )("shows pending feedback for a direct %s delete until it settles", async (_, row, message) => {
    const held = gate();
    onTestFinished(held.release);
    const removes = holdDeletes(held);
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu(row, "Move to trash");

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(store.notes.get("note-002")?.deleted_at).toBeNull();
    await chooseRowMenu(row, "Move to trash");
    expect(removes.calls()).toBe(1);
    expect(screen.getAllByText(message)).toHaveLength(1);

    held.release();
    await waitFor(() => expect(screen.queryByText(message)).toBeNull());
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
  });

  it.each(
    directRows,
  )("leaves a direct %s delete retryable after failure", async (_, row, message) => {
    const held = gate();
    onTestFinished(held.release);
    const removes = holdDeletes(held, true);
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu(row, "Move to trash");
    await screen.findByText(message);
    held.release();

    await waitFor(() => expect(screen.queryByText(message)).toBeNull());
    const error = await screen.findByText("offline");
    expect(error.closest("[role=status]")).toHaveAttribute("data-tone", "danger");
    expect(store.notes.get("note-002")?.deleted_at).toBeNull();
    await chooseRowMenu(row, "Move to trash");
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    expect(removes.calls()).toBe(2);
  });

  it("runs a different note delete while another is pending, with its own feedback", async () => {
    const first = gate();
    const second = gate();
    onTestFinished(first.release);
    onTestFinished(second.release);
    const noteReal = transport.notes.delete.bind(transport.notes);
    const remove = vi.spyOn(transport.notes, "delete").mockImplementation(async (id) => {
      if (id === "note-002") await first.held;
      if (id === "note-001") await second.held;
      return noteReal(id);
    });
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", "Move to trash");
    expect(await screen.findByText(/Moving note.*to Trash…/)).toBeInTheDocument();

    await chooseRowMenu("2026-05-16", "Move to trash");
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Moving note "2026-05-16" to Trash…')).toBeInTheDocument();
    expect(store.notes.get("note-001")?.deleted_at).toBeNull();
    expect(store.notes.get("note-002")?.deleted_at).toBeNull();

    second.release();
    await waitFor(() => expect(screen.queryByText("2026-05-16")).toBeNull());
    await waitFor(() =>
      expect(screen.queryByText('Moving note "2026-05-16" to Trash…')).toBeNull(),
    );
    expect(screen.getByText("mock-layer")).toBeInTheDocument();
    expect(screen.getByText('Moving note "mock-layer" to Trash…')).toBeInTheDocument();
    expect(store.notes.get("note-002")?.deleted_at).toBeNull();

    first.release();
    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    await waitFor(() =>
      expect(screen.queryByText('Moving note "mock-layer" to Trash…')).toBeNull(),
    );
  });

  // Until the links in notes' text are read, Move to trash says it is checking,
  // and a second one starts no second decision.
  it.each<[string, () => void, string, number, number]>([
    [
      "a linked note, then its folder",
      () => linkFromNote001("[\u005bmock-layer]]"),
      "decisions",
      1,
      0,
    ],
    ["an unlinked note, twice", () => {}, "mock-layer", 0, 1],
  ])("decides once while the text is read, for %s", async (_, setUp, second, dialogs, deletes) => {
    setUp();
    const held = gate();
    const texts = transport.notes.textsForLinks.bind(transport.notes);
    vi.spyOn(transport.notes, "textsForLinks").mockImplementation(async (ids) => {
      await held.held;
      return texts(ids);
    });
    const remove = vi.spyOn(transport.notes, "delete");
    await renderSidebar({ showing: "mock-layer" });

    await chooseRowMenu("mock-layer", "Move to trash");
    expect(await screen.findByText(/Checking links/)).toBeInTheDocument();
    await chooseRowMenu(second, "Move to trash");
    held.release();

    await waitFor(() => expect(screen.queryByText(/Checking links/)).toBeNull());
    await waitFor(() => expect(remove).toHaveBeenCalledTimes(deletes));
    expect(screen.queryAllByRole("dialog")).toHaveLength(dialogs);
  });

  it("lists a trashed note in the bin and restores it, with nothing more to say", async () => {
    trash("note-002");
    await renderSidebar({ showing: "decisions" });
    expect(screen.queryByText("mock-layer")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Trash" }));
    await screen.findByText("mock-layer");
    fireEvent.click(screen.getByRole("button", { name: "Restore mock-layer" }));

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    expect(store.notes.get("note-002")?.deleted_at ?? null).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each<[string, () => Promise<unknown>, string, string | null]>([
    ["its own name", nothing, "mock-layer", null],
    [
      "the next free name when its own is taken, and says so",
      () => transport.notes.createNote({ body: "", path: "Mock-Layer" }),
      "mock-layer 2",
      'A note named "mock-layer" is already there, so it came back as "mock-layer 2".',
    ],
  ])("restores a note whose folder is in the trash to Unfiled, under %s", async (_, given, path, said) => {
    // Trashing "decisions" takes mock-layer to the bin with it.
    await transport.folders.dirs.delete("decisions");
    await given();
    await openBin("mock-layer");

    fireEvent.click(screen.getByRole("button", { name: "Restore mock-layer" }));

    await waitFor(() => {
      const n = store.notes.get("note-002");
      expect(n?.deleted_at ?? null).toBeNull();
      expect(n?.path).toBe(path);
    });
    // The folder stays in the trash: restoring one note does not bring it back.
    const folders = await transport.folders.dirs.list({ include_deleted: true });
    expect(folders.find((f) => f.folder_path === "decisions")?.deleted_at).toBeTruthy();
    if (said) await screen.findByText(said);
  });

  it("says so when a restore keeps a note private", async () => {
    await transport.notes.delete("note-002");
    await transport.folders.settings.set("decisions", "shared");
    // The real transport adds this rule; the fake one restores plainly.
    const restore = transport.notes.restore.bind(transport.notes);
    vi.spyOn(transport.notes, "restore").mockImplementation(async (id, opts) => {
      const restored = await restore(id, opts);
      await transport.folders.settings.set("decisions/mock-layer", "private", "file");
      return restored;
    });
    await openBin("mock-layer");

    fireEvent.click(screen.getByRole("button", { name: "Restore mock-layer" }));

    expect(await screen.findByRole("status")).toHaveTextContent(
      /"mock-layer" stayed private\. It's now in "decisions", which agents can read\./,
    );
  });

  // A restored item meets one of its name: the stricter level wins, and the
  // toast says which item changed to which level.
  it.each([
    [
      "folder",
      "folder-now-private",
      'The folder "decisions" is now private, because the note "decisions" is private. Rename one of them, then share the folder again.',
    ],
    [
      "folder",
      "folder-now-shared",
      'The folder "decisions" is now shared, because the note "decisions" is shared. Rename one of them, then make the folder trusted again.',
    ],
    [
      "folder",
      "note-now-shared",
      'The note "decisions" is now shared, because the folder "decisions" kept its shared level. Rename one of them, then make the note trusted again.',
    ],
    [
      "note",
      "folder-now-private",
      'The folder "mock-layer" is now private, because the note "mock-layer" in "decisions" is private. Rename one of them, then share the folder again.',
    ],
    [
      "note",
      "note-now-private",
      'The note "mock-layer" is now private, because the folder "mock-layer" kept its private level in "decisions". Rename one of them, then share the note again.',
    ],
  ] as const)("says which one gave way when a restored %s meets one of its name: %s", async (kind, effect, text) => {
    // The real transport narrows the level; the fake one restores plainly.
    if (kind === "folder") {
      await transport.folders.dirs.delete("decisions");
      const restore = transport.folders.dirs.restore.bind(transport.folders.dirs);
      vi.spyOn(transport.folders.dirs, "restore").mockImplementation(async (path) => ({
        ...(await restore(path)),
        narrowed: [{ path: "decisions", effect }],
      }));
    } else {
      await transport.notes.delete("note-002");
      const restore = transport.notes.restore.bind(transport.notes);
      vi.spyOn(transport.notes, "restore").mockImplementation(async (id, opts) => ({
        ...(await restore(id, opts)),
        narrowed: [{ path: "decisions/mock-layer", effect }],
      }));
    }
    const name = kind === "folder" ? "decisions" : "mock-layer";
    await openBin(name);

    fireEvent.click(screen.getByRole("button", { name: `Restore ${name}` }));

    expect(await screen.findByRole("status")).toHaveTextContent(text);
  });

  /* Deleting for good takes a second click. */

  it.each<
    [
      string,
      () => unknown,
      string,
      string,
      string,
      string,
      ReadonlyArray<[string]>,
      ReadonlyArray<[string, { notes: string[] }]>,
      boolean,
    ]
  >([
    [
      "a note's Delete permanently",
      () => trash("note-002"),
      "mock-layer",
      "Delete mock-layer permanently",
      "Delete forever? (mock-layer)",
      "Delete forever?",
      [["note-002"]],
      [],
      true,
    ],
    [
      "a folder's Delete permanently, counting its note",
      () => transport.folders.dirs.delete("decisions"),
      "mock-layer",
      "Delete decisions permanently",
      "Delete folder and 1 note forever? (decisions)",
      "Delete folder and 1 note forever?",
      [],
      // Purging a folder takes its trashed notes with it, in the same write.
      [["decisions", { notes: ["note-002"] }]],
      true,
    ],
    [
      "an empty folder's Delete permanently, naming no notes",
      async () => {
        await transport.folders.dirs.create("empty");
        await transport.folders.dirs.delete("empty");
      },
      "empty",
      "Delete empty permanently",
      "Delete folder forever? (empty)",
      "Delete folder forever?",
      [],
      [["empty", { notes: [] }]],
      false,
    ],
    [
      "Empty trash, counting a folder and its note",
      () => transport.folders.dirs.delete("decisions"),
      "mock-layer",
      "Empty trash",
      "Delete 2 items forever?",
      "Delete 2 items forever?",
      [],
      [["decisions", { notes: ["note-002"] }]],
      true,
    ],
  ])("arms %s on the first click and deletes only on the second", async (_, given, shows, idle, armedName, armedText, notePurges, folderPurges, takesNote002) => {
    await given();
    const { notePurge, folderPurge } = await openBin(shows);

    fireEvent.click(screen.getByRole("button", { name: idle }));
    // Armed: the button says what the next click does, and nothing is gone.
    const armed = await screen.findByRole("button", { name: armedName });
    expect(armed).toHaveTextContent(armedText);
    expect(notePurge).not.toHaveBeenCalled();
    expect(folderPurge).not.toHaveBeenCalled();
    expect(store.notes.has("note-002")).toBe(true);

    fireEvent.click(armed);
    await screen.findByText("Trash is empty.");
    expect(notePurge.mock.calls).toEqual(notePurges);
    expect(folderPurge.mock.calls).toEqual(folderPurges);
    expect(store.notes.has("note-002")).toBe(!takesNote002);
    // No stale rows: the bin shows what the vault still holds in the trash.
    expect(await trashedInVault()).toEqual({ notes: [], folders: [] });
  });

  const disarms: ReadonlyArray<[string, (button: HTMLElement) => void]> = [
    ["Escape", (button) => fireEvent.keyDown(button, { key: "Escape" })],
    // Focus elsewhere, as after a click in Safari.
    ["Escape with focus elsewhere", () => fireEvent.keyDown(document.body, { key: "Escape" })],
    ["the pointer leaving", (button) => fireEvent.mouseLeave(button)],
    ["blur", (button) => fireEvent.blur(button)],
  ];
  it.each(
    [
      ["Delete permanently", "Delete mock-layer permanently", "Delete forever? (mock-layer)"],
      ["Empty trash", "Empty trash", "Delete 1 item forever?"],
    ].flatMap(([label, idle, armedName]) =>
      disarms.map(([way, disarm]) => [label, way, idle, armedName, disarm] as const),
    ),
  )("disarms %s on %s", async (_, __, idle, armedName, disarm) => {
    trash("note-002");
    const { notePurge } = await openBin("mock-layer");
    const button = screen.getByRole("button", { name: idle });
    // The Escape that disarms stops there, so it does not also close a drawer
    // or clear a selection through a document-level listener.
    const onDocumentEscape = vi.fn();
    document.addEventListener("keydown", onDocumentEscape);
    onTestFinished(() => document.removeEventListener("keydown", onDocumentEscape));

    fireEvent.click(button);
    await screen.findByRole("button", { name: armedName });
    disarm(button);
    await screen.findByRole("button", { name: idle });
    expect(onDocumentEscape).not.toHaveBeenCalled();

    // A click after a disarm only arms it again.
    fireEvent.click(button);
    expect(notePurge).not.toHaveBeenCalled();
    expect(store.notes.has("note-002")).toBe(true);
  });

  it.each<
    [
      string,
      string,
      () => unknown,
      string,
      string,
      () => Promise<{ id: string; inBin: string | null }>,
      ReadonlyArray<[string]>,
      ReadonlyArray<[string, { notes: string[] }]>,
    ]
  >([
    [
      "a folder's Delete permanently",
      "though a note lands in the folder",
      () => transport.folders.dirs.delete("decisions"),
      "Delete decisions permanently",
      "Delete folder and 1 note forever? (decisions)",
      async () => {
        const late = await transport.notes.createNote({ body: "x", path: "decisions/late" });
        await transport.notes.delete(late.note_id);
        refetchNotes();
        await screen.findByText("late");
        return { id: late.note_id, inBin: "late" };
      },
      [],
      [["decisions", { notes: ["note-002"] }]],
    ],
    [
      "Empty trash",
      "though another note is trashed",
      () => trash("note-002"),
      "Empty trash",
      "Delete 1 item forever?",
      async () => {
        await transport.notes.delete("note-001");
        refetchNotes();
        await screen.findByText("2026-05-16");
        return { id: "note-001", inBin: "2026-05-16" };
      },
      [["note-002"]],
      [],
    ],
    [
      // Brought back while it is armed (another tab, say): it is live again.
      "Empty trash",
      "though a note is restored",
      () => trash("note-002", "note-001"),
      "Empty trash",
      "Delete 2 items forever?",
      async () => {
        await transport.notes.restore("note-001");
        refetchNotes();
        await waitFor(() => expect(screen.queryByText("2026-05-16")).toBeNull());
        return { id: "note-001", inBin: null };
      },
      [["note-002"]],
      [],
    ],
  ])("%s deletes only what it counted when it armed, %s", async (_, __, given, idle, armedName, meanwhile, notePurges, folderPurges) => {
    await given();
    const { notePurge, folderPurge } = await openBin("mock-layer");

    fireEvent.click(screen.getByRole("button", { name: idle }));
    await screen.findByRole("button", { name: armedName });
    const kept = await meanwhile();
    // The label still counts what it armed.
    fireEvent.click(screen.getByRole("button", { name: armedName }));

    await waitFor(() => expect(screen.queryByText("mock-layer")).toBeNull());
    expect(notePurge.mock.calls).toEqual(notePurges);
    expect(folderPurge.mock.calls).toEqual(folderPurges);
    expect(store.notes.has("note-002")).toBe(false);
    expect(store.notes.has(kept.id)).toBe(true);
    if (kept.inBin) expect(screen.getByText(kept.inBin)).toBeInTheDocument();
    else expect(store.notes.get(kept.id)?.deleted_at).toBeNull();
  });

  it("says how many went when Empty trash stops partway", async () => {
    trash("note-001", "note-002", "note-003");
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
});

/* ─── Agent access ─── */

describe("Sidebar agent access", () => {
  const byPath = (rules: ReadonlyArray<FolderSetting>) =>
    [...rules].sort((a, b) => a.folder_path.localeCompare(b.folder_path));

  it.each<
    [
      string,
      string,
      ReadonlyArray<[string, "shared" | "trusted"]>,
      RegExp,
      FolderSetting[],
      string | null,
    ]
  >([
    [
      "a folder Trusted, marked on its row",
      "decisions",
      [],
      /^Trusted$/,
      [{ folder_path: "decisions", access: "trusted", kind: "folder" }],
      "Trusted, set here",
    ],
    // The old trust toggle deleted the whole rule, so "untrust" made a shared
    // folder private.
    [
      "a trusted folder back to Shared, which keeps it shared",
      "decisions",
      [["decisions", "trusted"]],
      /^Shared$/,
      [{ folder_path: "decisions", access: "shared", kind: "folder" }],
      "Shared, set here",
    ],
    [
      "a folder to Inherit, dropping its own rule",
      "decisions",
      [["decisions", "shared"]],
      /^Inherit/,
      [],
      null,
    ],
    // A file rule, so it reaches this note and nothing else.
    [
      "one note Shared, leaving its folder private, marked on its row only",
      "mock-layer",
      [],
      /^Shared$/,
      [{ folder_path: "decisions/mock-layer", access: "shared", kind: "file" }],
      "Shared, set here",
    ],
    // Private is normally unmarked, but an exception inside a shared parent
    // always shows.
    [
      "one note Private inside a shared folder, marked as the exception",
      "mock-layer",
      [["decisions", "shared"]],
      /^Private$/,
      [
        { folder_path: "decisions", access: "shared", kind: "folder" },
        { folder_path: "decisions/mock-layer", access: "private", kind: "file" },
      ],
      "Private, set here",
    ],
    [
      "one note Trusted, marked on its row",
      "mock-layer",
      [],
      /^Trusted$/,
      [{ folder_path: "decisions/mock-layer", access: "trusted", kind: "file" }],
      "Trusted, set here",
    ],
  ])("sets %s in one step", async (_, row, before, level, rules, mark) => {
    for (const [path, access] of before) await transport.folders.settings.set(path, access);
    await renderSidebar({ showing: "mock-layer" });

    await chooseLevel(row, level);

    await waitFor(async () =>
      expect(byPath(await transport.folders.settings.list())).toEqual(rules),
    );
    // Visible in the tree, so the level is something the user can see rather
    // than remember.
    if (mark) {
      await waitFor(() => expect(screen.getAllByRole("img", { name: mark })).toHaveLength(1));
    }
  });

  it.each([
    {
      name: "a folder above sets one",
      setUp: () => transport.folders.settings.set("decisions", "shared"),
      label: "Inherited: shared",
      says: /From decisions/,
    },
    {
      // The default level is for new notes; this one was here before it.
      name: "nothing does, while new notes default to shared",
      setUp: () => transport.folders.settings.setDefaultAccess("shared"),
      label: "Not set: private",
      says: /only to new notes/,
    },
  ])("says in the level menu what applies when the row has no rule of its own: $name", async ({
    setUp,
    label,
    says,
  }) => {
    await setUp();
    await renderSidebar({ showing: "mock-layer" });

    await openAccessMenu("mock-layer");

    const current = screen.getByRole("menuitemradio", { name: label });
    expect(current).toHaveAccessibleDescription(says);
    expect(current).toBeDisabled();
    expect(current).toHaveAttribute("aria-checked", "true");
    // Every level is offered, each with its one-line description.
    for (const name of ["Private", "Shared", "Trusted"]) {
      const item = screen.getByRole("menuitemradio", { name });
      expect(item).toHaveAccessibleDescription(/./);
      expect(item).toHaveAttribute("aria-checked", "false");
    }
  });

  it("marks what a note inherits, dimmed, so it never looks private", async () => {
    await transport.folders.settings.set("decisions", "shared");
    await renderSidebar({ showing: "mock-layer" });
    const inherited = await screen.findByRole("img", {
      name: /^Shared, inherited, from decisions$/,
    });
    expect(inherited).toHaveAttribute("data-inherited");
    // Spoken after the name.
    const row = inherited.closest("button") as HTMLElement;
    const name = within(row).getByText("mock-layer");
    expect(name.compareDocumentPosition(inherited) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  // The server tells a tab nothing of its own writes, so each must be read back.
  it.each<[string, string, RuleKind, () => Promise<void>, string, string | null]>([
    [
      "private, once a folder is trashed and an import brings its path back",
      "decisions",
      "folder",
      async () => {
        await chooseRowMenu("decisions", "Move to trash");
        await waitFor(() => expect(screen.queryByText("decisions")).toBeNull());
        await transport.notes.createNote({ body: "", path: "decisions/imported" });
        refetchNotes();
      },
      "imported",
      null,
    ],
    [
      "the note's own level, once it is renamed",
      "decisions/mock-layer",
      "file",
      async () => void (await renameRow("mock-layer", "renamed")),
      "renamed",
      "Trusted, set here",
    ],
  ])("shows %s", async (_, key, kind, act, showing, mark) => {
    await transport.folders.settings.set(key, "trusted", kind);
    await renderSidebar({ showing: "mock-layer" });
    await screen.findByRole("img", { name: "Trusted, set here" });

    await act();

    await screen.findByText(showing);
    await waitFor(() =>
      expect(
        screen.queryAllByRole("img", { name: /^(Shared|Trusted)/ }).map((el) => el.ariaLabel),
      ).toEqual(mark ? [mark] : []),
    );
  });

  it("counts apart the notes that stay private in a folder it opens, before and after", async () => {
    await seedLargeFolder();
    for (const n of [0, 1]) {
      await transport.folders.settings.set(`archive/n${n}`, "private", "file");
    }
    await renderSidebar({ showing: "mock-layer" });

    await chooseLevel("archive", /^Shared$/);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(/28 notes in this folder become readable/);
    expect(dialog).toHaveTextContent(/2 private notes stay private/);

    fireEvent.click(within(dialog).getByRole("button", { name: "Share folder" }));
    expect(await screen.findByText(/^2 notes in "archive" stayed private/)).toBeInTheDocument();
  });

  /**
   * Opening a folder of 25 or more notes to agents asks first, counting its
   * notes from the explorer's list. With no list landed there is no count
   * (0 would be under the threshold and open a folder of any size unasked),
   * so the folder is left as it is. A refetch keeps a list that landed.
   */
  it.each<
    [
      string,
      "asks first" | "leaves it as it is",
      (list: MockInstance) => void,
      string,
      (list: MockInstance) => Promise<void>,
    ]
  >([
    ["listed", "asks first", () => {}, "mock-layer", nothing],
    [
      "listed, with a refetch in flight",
      "asks first",
      () => {},
      "mock-layer",
      async (list) => {
        list.mockReturnValue(new Promise(() => {}));
        refetchNotes();
      },
    ],
    [
      "not listed: the list failed",
      "leaves it as it is",
      (list) => list.mockRejectedValue(new Error("502")),
      "archive",
      nothing,
    ],
    [
      "not listed: a refetch after a failed list is in flight",
      "leaves it as it is",
      (list) => list.mockRejectedValueOnce(new Error("502")),
      "archive",
      async (list) => {
        await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
        list.mockReturnValue(new Promise(() => {}));
        refetchNotes();
        expect(list).toHaveBeenCalledTimes(2);
      },
    ],
  ])("when a large folder's notes are %s, sharing it %s", async (_, outcome, given, showing, meanwhile) => {
    await seedLargeFolder();
    const list = vi.spyOn(transport.notes, "list");
    given(list);
    const set = vi.spyOn(transport.folders.settings, "set");
    await renderSidebar({ showing });
    await meanwhile(list);

    await chooseLevel("archive", /^Shared$/);

    if (outcome === "asks first") {
      expect(await screen.findByRole("dialog")).toHaveTextContent(/30 notes in this folder/);
      expect(screen.queryByText(/could not count the notes/i)).not.toBeInTheDocument();
    } else {
      await waitFor(() =>
        expect(screen.getByText(/could not count the notes in this folder/i)).toBeInTheDocument(),
      );
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    }
    expect(set).not.toHaveBeenCalled();
  });
});

/* ─── Copies ─── */

describe("Sidebar Make a copy", () => {
  it.each([
    [
      "note",
      "mock-layer",
      "decisions/mock-layer",
      ["decisions/mock-layer", "decisions/mock-layer copy", "decisions/mock-layer copy 2"],
    ],
    // A folder's copy holds copies of its notes.
    [
      "folder",
      "decisions",
      "decisions copy",
      ["decisions copy 2/mock-layer", "decisions copy/mock-layer"],
    ],
  ])("names a second copy of a %s 'copy 2', not the first copy's name", async (_, row, prefix, paths) => {
    await renderSidebar({ showing: row });

    for (const copy of [`${row} copy`, `${row} copy 2`]) {
      await chooseRowMenu(row, "Make a copy");
      await waitFor(() => expect(screen.getByText(copy)).toBeInTheDocument());
    }

    expect(screen.queryByText(/Couldn't/)).not.toBeInTheDocument();
    const all = [...store.notes.values()].flatMap((n) =>
      n.path?.startsWith(prefix) ? [n.path] : [],
    );
    expect(all.sort()).toEqual(paths);
  });
});
