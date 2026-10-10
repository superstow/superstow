import { describe, expect, it } from "vitest";
import type { Folder, FolderSetting } from "@/lib/api/types";
import {
  accessChanges,
  declareFolder,
  followNoteRename,
  moveRules,
  PlanError,
  planFolderMove,
  planFolderPurge,
  planFolderRestore,
  planFolderTrash,
  pruneExpiredFolders,
  setRule,
} from "@/lib/folders/plan";

const note = (note_id: string, path: string | null, deleted_at: string | null = null) => ({
  note_id,
  path,
  deleted_at,
});
const folder = (folder_path: string, deleted_at: string | null = null): Folder => ({
  folder_path,
  deleted_at,
});
const rule = (
  folder_path: string,
  access: FolderSetting["access"],
  kind: FolderSetting["kind"] = "folder",
): FolderSetting => ({ folder_path, access, kind });

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e instanceof PlanError ? e.code : "other";
  }
  return "none";
};

describe("planFolderMove", () => {
  const notes = [
    note("a", "work/plan"),
    note("b", "work/sub/deep"),
    note("c", "workshop/tools"),
    note("d", "work/old", "2026-10-01T00:00:00Z"),
  ];
  const folders = [folder("work"), folder("work/empty"), folder("workshop")];

  it("moves live notes, markers and rules at or under the folder, and nothing beside it", () => {
    const plan = planFolderMove(
      notes,
      folders,
      [rule("work", "shared"), rule("work/plan", "private", "file"), rule("workshop", "trusted")],
      "work",
      "archive/work",
    );
    expect(Object.fromEntries(plan.notePaths)).toEqual({
      a: "archive/work/plan",
      b: "archive/work/sub/deep",
    });
    expect(plan.folders.map((f) => f.folder_path).sort()).toEqual([
      "archive/work",
      "archive/work/empty",
      "workshop",
    ]);
    expect(plan.rules).toEqual(
      expect.arrayContaining([
        rule("archive/work", "shared"),
        rule("archive/work/plan", "private", "file"),
        rule("workshop", "trusted"),
      ]),
    );
    expect(plan.rules).toHaveLength(3);
  });

  it("refuses an occupied destination, its own subtree, and a no-op", () => {
    expect(code(() => planFolderMove(notes, folders, [], "work", "workshop"))).toBe("conflict");
    expect(code(() => planFolderMove(notes, [folder("dest")], [], "work", "dest"))).toBe(
      "conflict",
    );
    expect(code(() => planFolderMove(notes, folders, [], "work", "work/inner"))).toBe("invalid");
    expect(code(() => planFolderMove(notes, folders, [], "work", "work"))).toBe("invalid");
    expect(code(() => planFolderMove(notes, folders, [], "work", "../escape"))).toBe("invalid");
  });

  it("does not count trashed notes or folders as occupying the destination", () => {
    const plan = planFolderMove(
      [note("a", "work/x"), note("z", "dest/gone", "2026-10-01T00:00:00Z")],
      [folder("work"), folder("dest", "2026-10-01T00:00:00Z")],
      [],
      "work",
      "dest",
    );
    expect(plan.notePaths.get("a")).toBe("dest/x");
    expect(plan.folders.find((f) => f.folder_path === "dest")?.deleted_at).toBeNull();
  });
});

describe("planFolderTrash and planFolderRestore", () => {
  const now = "2026-10-10T00:00:00Z";

  it("trashes the folder, the markers beneath it and its live notes", () => {
    const plan = planFolderTrash(
      [note("a", "work/x"), note("b", "work/sub/y"), note("c", "other/z")],
      [folder("work/sub"), folder("other")],
      "work",
      now,
    );
    expect(plan.trashNotes).toEqual(["a", "b"]);
    // The folder had no marker of its own (only implied by its notes), so one
    // is made, or it could not be shown in the trash or restored as a unit.
    expect(plan.folders).toEqual([folder("work/sub", now), folder("other"), folder("work", now)]);
  });

  it("restores the folder, the trashed markers beneath it and its trashed notes", () => {
    const plan = planFolderRestore(
      [note("a", "work/x", now), note("b", "elsewhere", now)],
      [folder("work", now), folder("work/sub", now)],
      "work",
    );
    expect(plan.restoreNotes).toEqual(["a"]);
    expect(plan.folders).toEqual([folder("work"), folder("work/sub")]);
  });

  it("does not find a folder that is not in the trash", () => {
    expect(code(() => planFolderRestore([], [folder("work")], "work"))).toBe("not_found");
    expect(code(() => planFolderPurge([folder("work")], "work"))).toBe("not_found");
  });

  it("purges a trashed folder and the trashed markers beneath it only", () => {
    expect(
      planFolderPurge([folder("work", now), folder("work/sub", now), folder("worker")], "work"),
    ).toEqual([folder("worker")]);
  });
});

describe("declareFolder and pruneExpiredFolders", () => {
  it("declares once, and revives a trashed folder", () => {
    const once = declareFolder([], "inbox");
    expect(declareFolder(once, "inbox")).toBe(once);
    expect(declareFolder([folder("inbox", "2026-10-01T00:00:00Z")], "inbox")).toEqual([
      folder("inbox"),
    ]);
  });

  it("drops only folders trashed before retention", () => {
    const now = new Date("2026-10-31T00:00:00Z");
    const folders = [
      folder("old", "2026-09-01T00:00:00Z"),
      folder("recent", "2026-10-20T00:00:00Z"),
      folder("live"),
    ];
    expect(pruneExpiredFolders(folders, now).map((f) => f.folder_path)).toEqual(["recent", "live"]);
  });
});

describe("rules", () => {
  it("moves rules under a folder, letting the destination win a clash", () => {
    const moved = moveRules(
      [
        rule("work", "shared"),
        rule("work/secret", "private", "file"),
        rule("dest/secret", "trusted"),
      ],
      "work",
      "dest",
    );
    expect(moved).toEqual([rule("dest/secret", "trusted"), rule("dest", "shared")]);
  });

  it("carries a note's own rule through a rename, and drops it when unfiled", () => {
    const rules = [rule("a/note", "private", "file"), rule("a", "shared")];
    expect(followNoteRename(rules, "a/note", "b/note")).toEqual([
      rule("a", "shared"),
      rule("b/note", "private", "file"),
    ]);
    expect(followNoteRename(rules, "a/note", null)).toEqual([rule("a", "shared")]);
    expect(followNoteRename(rules, "a/other", "b/other")).toBe(rules);
  });

  it("refuses a rule of the other kind on the same key", () => {
    const rules = [rule("work/report", "shared", "file")];
    expect(code(() => setRule(rules, "work/report", "folder", "trusted"))).toBe("conflict");
    expect(setRule(rules, "work/report", "file", "trusted")).toEqual([
      rule("work/report", "trusted", "file"),
    ]);
    expect(setRule(rules, "work/report", "file", null)).toEqual([]);
  });

  it("reports only the notes whose effective level changes", () => {
    const notes = [
      { ...note("a", "work/x"), access: "private" as const },
      { ...note("b", "home/y"), access: "private" as const },
      { ...note("c", "work/z"), access: "shared" as const },
      { ...note("d", null), access: "shared" as const },
    ];
    const changes = accessChanges(notes, [rule("work", "shared")]);
    expect(Object.fromEntries(changes)).toEqual({ a: "shared", d: "private" });
  });
});

describe("rulesForBridges", () => {
  it("keeps open rules and the private exceptions inside them, nothing else", async () => {
    const { rulesForBridges } = await import("@/lib/folders/plan");
    const rules = [
      rule("capture", "trusted"),
      rule("capture/journal", "private"),
      rule("health", "private"),
      rule("work/plan", "shared", "file"),
    ];
    expect(rulesForBridges(rules)).toEqual([
      rule("capture", "trusted"),
      rule("capture/journal", "private"),
      rule("work/plan", "shared", "file"),
    ]);
  });
});
