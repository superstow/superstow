/**
 * The explorer's writes, called directly: what each refuses before it writes
 * anything. The explorer's own suite covers the writes as a person makes them.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExplorerActions } from "@/lib/notes/explorer-actions";
import { UNFILED } from "@/lib/notes/tree";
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
});

type Actions = ReturnType<typeof createExplorerActions>;

/** The explorer's writes over the seeded vault, and what they last said. */
async function explorer() {
  const notes = await transport.notes.list({ include_deleted: true });
  const live = notes.filter((n) => n.deleted_at === null);
  const folders = await transport.folders.dirs.list({ include_deleted: true });
  let said: string | null = null;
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
    moveToasts: { push: none },
    openFolder: none,
    revealFolder: none,
    moveOpenFolders: none,
    moveFolderBookmarks: none,
  });
  return { actions, said: () => said };
}

/** Every note's path and every folder, as the vault holds them. */
const vault = () => ({
  notes: [...store.notes.values()].map((n) => `${n.note_id}:${n.path}`).sort(),
  folders: [...store.folders.keys()].sort(),
});

const unfiled = { kind: "folder", folderPath: UNFILED } as const;
const decisions = { kind: "folder", folderPath: "decisions" } as const;

describe("explorer writes", () => {
  it.each<[string, (a: Actions) => Promise<void>, RegExp]>([
    [
      "a new folder with a control character",
      (a) => a.createFolder(null, "bad\u0007name"),
      /control characters/,
    ],
    ["a new folder with an empty segment", (a) => a.createFolder(null, "a//b"), /empty segment/],
    ["a new folder named '..'", (a) => a.createFolder("decisions", ".."), /'\.\.' or '\.'/],
    ["naming Unfiled 'Unfiled'", (a) => a.runRename(unfiled, UNFILED), /notes with no folder/],
    ["naming Unfiled '..'", (a) => a.runRename(unfiled, ".."), /'\.\.' or '\.'/],
    [
      "moving a folder into itself",
      (a) => a.resolveAndMove(decisions, "decisions"),
      /its own subtree/,
    ],
    [
      "moving a folder into a folder inside it",
      (a) => a.resolveAndMove(decisions, "decisions/inner"),
      /its own subtree/,
    ],
  ])("refuses %s, says why and writes nothing", async (_, run, why) => {
    const before = vault();
    const { actions, said } = await explorer();

    await run(actions);

    expect(said()).toMatch(why);
    expect(vault()).toEqual(before);
  });

  it.each<[string, (a: Actions) => Promise<void>]>([
    ["a new folder with a blank name", (a) => a.createFolder(null, "   ")],
    [
      "a rename to an empty name",
      (a) =>
        a.runRename({ kind: "note", noteId: "note-002", currentPath: "decisions/mock-layer" }, ""),
    ],
    [
      "a rename to the name it has",
      (a) =>
        a.runRename(
          { kind: "note", noteId: "note-002", currentPath: "decisions/mock-layer" },
          "mock-layer",
        ),
    ],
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
});
