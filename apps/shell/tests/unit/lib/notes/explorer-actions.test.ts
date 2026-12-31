/**
 * The explorer's writes, called directly: the naming, clash and path rules
 * each one keeps. The explorer's own suite covers the writes as a person
 * makes them: what they click and what they see.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExplorerActions, type MenuTarget } from "@/lib/notes/explorer-actions";
import { UNFILED } from "@/lib/notes/tree";
import { flushOpenEditors } from "@/lib/notes/unsaved-edits";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  vi.restoreAllMocks();
});

type Actions = ReturnType<typeof createExplorerActions>;

/** The explorer's writes over the seeded vault, and what they last said. */
async function explorer() {
  const notes = await transport.notes.list({ include_deleted: true });
  const live = notes.filter((n) => n.deleted_at === null);
  const folders = await transport.folders.dirs.list({ include_deleted: true });
  let said: string | null = null;
  const toasts: string[] = [];
  const none = () => {};
  const actions = createExplorerActions({
    store: { allNotes: () => notes },
    liveNotes: () => live,
    notesById: () => new Map(live.map((n) => [n.note_id, n])),
    folderMarkers: () => folders,
    refetchFolders: none,
    folderRules: () => [],
    loadedRules: () => [],
    accessRules: () => [],
    billing: () => undefined,
    activeNoteId: () => null,
    navigate: none,
    setMutationError: (message) => {
      said = message;
    },
    moveToasts: { push: ({ message }) => toasts.push(message) },
    openFolder: none,
    revealFolder: none,
    moveOpenFolders: none,
    moveFolderBookmarks: none,
  });
  return { actions, said: () => said, toasts };
}

/** Every note's path and every folder, as the vault holds them. */
const vault = () => ({
  notes: [...store.notes.values()].map((n) => `${n.note_id}:${n.path}`).sort(),
  folders: [...store.folders.keys()].sort(),
});

/** Put a note at `path` in the vault; the explorer lists it when made. */
const noteAt = (path: string) => transport.notes.createNote({ body: "", path });

/** Put a live note at `path` straight into the vault, with no folder marker. */
function storeNoteAt(path: string) {
  const seeded = store.notes.get("note-001");
  if (!seeded) throw new Error("seed changed");
  store.notes.set(`note-at-${path}`, { ...seeded, note_id: `note-at-${path}`, path });
}

/** Declare a folder in the vault, trashed when `deletedAt` is set. */
function markFolder(folderPath: string, deletedAt: string | null) {
  store.folders.set(folderPath, { folder_path: folderPath, deleted_at: deletedAt });
}

/** A note with no folder, which Unfiled would file under its kept name. */
async function unfiledNote(name: string) {
  const loose = await transport.notes.createNote({ body: "x" });
  const kept = store.notes.get(loose.note_id);
  if (!kept) throw new Error("not made");
  kept.unfiled_name = name;
  return loose.note_id;
}

const unfiled = { kind: "folder", folderPath: UNFILED } as const;
const decisions = { kind: "folder", folderPath: "decisions" } as const;
const mockLayer = {
  kind: "note",
  noteId: "note-002",
  currentPath: "decisions/mock-layer",
} as const;
const nothing = async () => {};

describe("explorer writes", () => {
  it.each<[string, () => Promise<unknown>, (a: Actions) => Promise<void>, RegExp | string]>([
    [
      "a new folder named '..'",
      nothing,
      (a) => a.createFolder("decisions", ".."),
      /'\.\.' or '\.'/,
    ],
    [
      "naming Unfiled 'Unfiled'",
      nothing,
      (a) => a.runRename(unfiled, UNFILED),
      /notes with no folder/,
    ],
    ["naming Unfiled '..'", nothing, (a) => a.runRename(unfiled, ".."), /'\.\.' or '\.'/],
    [
      "naming a folder 'Unfiled'",
      nothing,
      (a) => a.runRename(decisions, UNFILED),
      /notes with no folder/,
    ],
    [
      "a name holding a /, pasted in",
      nothing,
      (a) => a.runRename(mockLayer, "elsewhere/moved"),
      /can't contain/,
    ],
    [
      "a folder renamed onto a folder that exists",
      nothing,
      (a) => a.runRename({ kind: "folder", folderPath: "captures" }, "decisions"),
      /already exists/i,
    ],
    [
      "moving a folder into a folder inside it",
      nothing,
      (a) => a.resolveAndMove(decisions, "decisions/inner"),
      /its own subtree/,
    ],
    [
      "moving a folder into Unfiled",
      nothing,
      (a) => a.resolveAndMove({ kind: "folder", folderPath: "captures" }, UNFILED),
      /Only notes can go in "Unfiled"/,
    ],
    [
      "moving a note onto a path another note has, ignoring case",
      () => noteAt("captures/Mock-Layer"),
      (a) => a.resolveAndMove({ kind: "note", noteId: "note-002" }, "captures"),
      'A note named "mock-layer" is already there.',
    ],
  ])("refuses %s, says why and writes nothing", async (_, given, run, why) => {
    await given();
    const before = vault();
    const { actions, said } = await explorer();

    await run(actions);

    expect(said()).toMatch(why);
    expect(vault()).toEqual(before);
  });

  it.each<[string, () => Promise<unknown>, MenuTarget, string, RegExp | string]>([
    [
      "a name holding a character links use",
      nothing,
      mockLayer,
      "Plan #2",
      /used for links between notes/,
    ],
    [
      "a note's name another note has in its folder, ignoring case",
      () => noteAt("decisions/Other"),
      mockLayer,
      "other",
      'A note named "other" is already there.',
    ],
    [
      "a folder's name that lands a note on another's path, ignoring case",
      () => noteAt("Choices/mock-layer"),
      decisions,
      "choices",
      /already there/,
    ],
    [
      "naming Unfiled where a note it would file already is",
      async () => {
        await unfiledNote("Plan");
        await noteAt("Inbox/plan");
      },
      unfiled,
      "Inbox",
      /already there/,
    ],
  ])("refuses %s before the rename starts", async (_, given, target, name, why) => {
    await given();
    const { actions } = await explorer();

    expect(actions.renameRefusal(target, name)).toMatch(why);
  });

  it.each<[string, () => Promise<unknown>, MenuTarget, string, () => Promise<void>]>([
    [
      "a note within its folder",
      nothing,
      mockLayer,
      "d",
      async () => expect(store.notes.get("note-002")?.path).toBe("decisions/d"),
    ],
    [
      "a nested folder within its parent",
      () => transport.folders.dirs.create("decisions/old"),
      { kind: "folder", folderPath: "decisions/old" },
      "new",
      async () => {
        const paths = (await transport.folders.dirs.list()).map((f) => f.folder_path);
        expect(paths).toContain("decisions/new");
        expect(paths).not.toContain("decisions/old");
      },
    ],
    [
      "a folder whose notes already share a path in different cases",
      async () => {
        // Held as they are: opening the vault would otherwise mend the pair first.
        vi.spyOn(transport.notes, "repairDuplicatePaths").mockResolvedValue(false);
        await noteAt("decisions/Mock-Layer");
      },
      decisions,
      "choices",
      async () => {
        expect(store.notes.get("note-002")?.path).toBe("choices/mock-layer");
        expect([...store.notes.values()].map((n) => n.path)).toContain("choices/Mock-Layer");
      },
    ],
  ])("renames %s, saying nothing", async (_, given, target, name, landed) => {
    await given();
    const { actions, said } = await explorer();

    // The explorer asks first, as the name is typed, and only then renames.
    expect(actions.renameRefusal(target, name)).toBeNull();
    await actions.runRename(target, name);

    expect(said()).toBeNull();
    await landed();
  });

  it.each<[string, (a: Actions) => Promise<void>]>([
    ["a new folder with a blank name", (a) => a.createFolder(null, "   ")],
    ["a rename to an empty name", (a) => a.runRename(mockLayer, "")],
    ["a rename to the name it has", (a) => a.runRename(mockLayer, "mock-layer")],
    [
      "a note moved to the folder it is in",
      (a) => a.resolveAndMove({ kind: "note", noteId: "note-002" }, "decisions"),
    ],
    ["a folder moved to where it is", (a) => a.resolveAndMove(decisions, null)],
  ])("does nothing, and says nothing, for %s", async (_, run) => {
    const before = vault();
    const { actions, said } = await explorer();

    await run(actions);

    expect(said()).toBeNull();
    expect(vault()).toEqual(before);
  });

  /**
   * A copy's name must miss every folder the vault knows: a trashed one
   * (restoring it would land on the copy), an empty one (only its marker
   * names it), and one no marker declares (only its notes name it).
   */
  it.each<[string, () => unknown]>([
    ["a trashed folder", () => markFolder("decisions copy", "2026-01-01T00:00:00Z")],
    ["an empty folder", () => markFolder("decisions copy", null)],
    ["a folder only its notes name", () => storeNoteAt("decisions copy/loose")],
  ])("names a folder's copy past a name %s already holds", async (_, holdName) => {
    await holdName();
    const { actions, said } = await explorer();

    await actions.duplicateFolder("decisions");

    expect(said()).toBeNull();
    expect([...store.notes.values()].map((n) => n.path)).toContain("decisions copy 2/mock-layer");
  });
});

it("copies a folder whose notes share a name, each under a name of its own", async () => {
  // An agent's note at the path of a private one, and one with the name after it.
  await storeNoteAt("decisions/Mock-Layer");
  await storeNoteAt("decisions/mock-layer 2");
  const { actions, said } = await explorer();

  await actions.duplicateFolder("decisions");

  expect(said()).toBeNull();
  const copies = [...store.notes.values()].filter((n) => n.path?.startsWith("decisions copy/"));
  expect(copies.map((n) => n.path?.toLowerCase()).sort()).toEqual([
    "decisions copy/mock-layer",
    "decisions copy/mock-layer 2",
    "decisions copy/mock-layer 3",
  ]);
});

it("a level that was set is not called refused when the read after it fails", async () => {
  vi.spyOn(transport.folders.settings, "list").mockRejectedValue(new Error("502"));
  const { actions, said } = await explorer();

  await actions.writeAccess("decisions", "folder", "shared");

  expect(said()).toBeNull();
  expect(store.folderSettings.get("decisions")?.access).toBe("shared");
});

it("names the original with every copy, for the copy to be no more open than it", async () => {
  const note = vi.spyOn(transport.notes, "createNote");
  const folder = vi.spyOn(transport.folders.dirs, "create");
  const { actions } = await explorer();

  await actions.duplicateNote("note-002");
  await actions.duplicateFolder("decisions");

  expect(note.mock.calls[0]?.[0]).toMatchObject({ copyOf: "note-002" });
  expect(note.mock.calls.slice(1).map(([input]) => input.copyOf)).toContain("note-002");
  expect(note.mock.calls.every(([input]) => input.copyOf)).toBe(true);
  expect(folder).toHaveBeenCalledWith("decisions copy", { copyOf: "decisions" });
});

describe("a move or rename on its way", () => {
  /** Whether leaving the page now would be asked about. */
  const asks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

  const plan: MenuTarget = { kind: "note", noteId: "note-002", currentPath: "work/plan" };
  it.each<[string, (a: Actions) => Promise<unknown>]>([
    ["a note moved", (a) => a.resolveAndMove({ kind: "note", noteId: "note-002" }, "captures")],
    ["a note renamed", (a) => a.runRename(plan, "other")],
    ["a folder moved", (a) => a.resolveAndMove({ kind: "folder", folderPath: "decisions" }, "x")],
    ["loose notes filed", (a) => a.runRename({ kind: "folder", folderPath: UNFILED }, "loose")],
  ])("is held until it is saved, and says which links were left: %s", async (_what, act) => {
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const { notes, folders } = transport;
    const { updateMetadata } = notes;
    const { move, fileUnfiled } = folders.dirs;
    vi.spyOn(notes, "updateMetadata").mockImplementation(async (...args) => ({
      ...(await held.then(() => updateMetadata(...args))),
      linksLeft: true,
    }));
    vi.spyOn(folders.dirs, "move").mockImplementation(async (...args) => ({
      ...(await held.then(() => move(...args))),
      linksLeft: true,
    }));
    vi.spyOn(folders.dirs, "fileUnfiled").mockImplementation(async (...args) => ({
      ...(await held.then(() => fileUnfiled(...args))),
      linksLeft: true,
    }));
    const { actions, toasts } = await explorer();
    expect(asks()).toBe(false);
    const acting = act(actions);
    expect([asks(), actions.saving()]).toEqual([true, false]);
    // A lock waits for it, or the key it needs would go.
    expect(flushOpenEditors()).toBeInstanceOf(Promise);
    await vi.waitFor(() => expect(actions.saving()).toBe(true));
    release();
    await acting;
    expect([asks(), actions.saving(), flushOpenEditors()]).toEqual([false, false, undefined]);
    expect(toasts.join()).toMatch(/could not be opened or changed/);
  });
});
