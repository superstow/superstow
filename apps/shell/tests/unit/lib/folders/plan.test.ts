import { describe, expect, it } from "vitest";
import type { Folder, FolderSetting } from "@/lib/api/types";
import {
  accessChanges,
  carryNoteRules,
  declareFolder,
  followNoteRename,
  holdNotesPrivate,
  moveRules,
  PlanError,
  planFileUnfiled,
  planFolderMove,
  planFolderMoveRules,
  planFolderPurge,
  planFolderPurgeNotes,
  planFolderRestore,
  planFolderTrash,
  planMoveRules,
  planNoteMoveRules,
  planNotesRestore,
  pruneExpiredFolders,
  rulesForBridges,
  setRule,
  withKeptPrivate,
} from "@/lib/folders/plan";
import { resolveAccess, rulesFrom } from "@/lib/folders/sharing";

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
      [
        rule("archive", "shared"),
        rule("work", "shared"),
        rule("work/plan", "private", "file"),
        rule("workshop", "trusted"),
      ],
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
    expect(plan.rules).toHaveLength(4);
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

  it("refuses a destination where a note already has a path, ignoring case", () => {
    const at = [note("p", "Dest/Plan"), note("q", "work/Plan")];
    expect(
      code(() => planFolderMove(at, [folder("Dest"), folder("work")], [], "work", "dest")),
    ).toBe("conflict");
    expect(() => planFolderMove(at, [folder("Dest"), folder("work")], [], "work", "dest")).toThrow(
      /"Plan" is already there/,
    );
  });

  it("moves a folder whose notes already share a path in different cases", () => {
    const plan = planFolderMove(
      [note("u", "work/Plan"), note("l", "work/plan")],
      [folder("work")],
      [],
      "work",
      "done",
    );
    expect(plan.notePaths.get("u")).toBe("done/Plan");
    expect(plan.notePaths.get("l")).toBe("done/plan");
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
      [],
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
      [],
      "work",
    );
    expect(plan.restoreNotes).toEqual(["a"]);
    expect(plan.folders).toEqual([folder("work"), folder("work/sub")]);
  });

  it("clears the rules at or under a trashed folder and keeps them for a restore", () => {
    const rules = [
      rule("work", "shared"),
      rule("work/sub", "trusted"),
      rule("work/x", "private", "file"),
      rule("workshop", "shared"),
    ];
    const trashed = planFolderTrash(
      [note("a", "work/x"), note("b", "work/y")],
      [],
      rules,
      "work",
      now,
    );
    expect(trashed.rules).toEqual([rule("workshop", "shared")]);
    expect(trashed.noteLevels).toEqual(new Map([["a", "private"]]));
    expect(trashed.folders).toEqual([
      {
        folder_path: "work",
        deleted_at: now,
        trashed_rules: [rule("work", "shared"), rule("work/sub", "trusted")],
      },
    ]);

    const restored = planFolderRestore(
      [note("a", "work/x", now)],
      trashed.folders,
      trashed.rules,
      "work",
    );
    expect(restored.rules).toEqual([
      rule("workshop", "shared"),
      rule("work", "shared"),
      rule("work/sub", "trusted"),
    ]);
    // Nothing kept on the marker once it is back.
    expect(restored.folders).toEqual([folder("work")]);
  });

  it("a rule set at the path since the trash wins over the kept one", () => {
    const restored = planFolderRestore(
      [],
      [{ folder_path: "work", deleted_at: now, trashed_rules: [rule("work", "trusted")] }],
      [rule("work", "private")],
      "work",
    );
    expect(restored.rules).toEqual([rule("work", "private")]);
  });

  it("does not find a folder that is not in the trash", () => {
    expect(code(() => planFolderRestore([], [folder("work")], [], "work"))).toBe("not_found");
    expect(code(() => planFolderPurge([folder("work")], "work"))).toBe("not_found");
  });

  it("purges a trashed folder and the trashed markers beneath it only", () => {
    expect(
      planFolderPurge([folder("work", now), folder("work/sub", now), folder("worker")], "work"),
    ).toEqual([folder("worker")]);
  });

  describe("the notes a permanent delete takes", () => {
    const notes = [
      note("in", "work/plan", now),
      note("deep", "work/sub/deep", now),
      note("own-name", "work", now),
      note("live", "work/live"),
      note("beside", "worker/plan", now),
      note("top", null, now),
    ];

    it("takes every trashed note at or under the folder, and nothing live or beside it", () => {
      expect(planFolderPurgeNotes(notes, "work")).toEqual(["in", "deep", "own-name"]);
    });

    it("takes only the listed ones when given a list, and never a live note", () => {
      expect(planFolderPurgeNotes(notes, "work", ["deep", "live", "beside"])).toEqual(["deep"]);
      expect(planFolderPurgeNotes(notes, "work", [])).toEqual([]);
    });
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

describe("planFileUnfiled", () => {
  const unfiled = [note("note_aaaa1111", null), note("b", "x/y"), note("note_cccc", null, "t")];

  it("files live notes with no folder under the name each shows, and makes the folder", () => {
    const plan = planFileUnfiled(unfiled, [], [], "Inbox");
    expect(Object.fromEntries(plan.notePaths)).toEqual({ note_aaaa1111: "Inbox/Note 1111" });
    expect(plan.folders).toEqual([folder("Inbox")]);
    expect(plan.rules).toEqual([]);
  });

  it("holds them private when the folder is one agents can read", () => {
    const rules = [rule("Open", "shared")];
    const plan = planFileUnfiled(unfiled, [folder("Open")], rules, "Open");
    expect(plan.rules).toEqual([rule("Open", "shared"), rule("Open/Note 1111", "private", "file")]);
  });

  it("holds them private in a trusted folder beside a private note of the same name", () => {
    const pair = [rule("work", "trusted"), rule("work", "private", "file")];
    for (const rules of [pair, [...pair].reverse()]) {
      const plan = planFileUnfiled(unfiled, [folder("work")], rules, "work");
      expect(plan.rules).toContainEqual(rule("work/Note 1111", "private", "file"));
    }
  });

  it("refuses a bad name", () => {
    expect(code(() => planFileUnfiled([], [], [], "../escape"))).toBe("invalid");
  });

  it("refuses a folder where a note already has a filed note's name, ignoring case", () => {
    const named = { ...note("u", null), unfiled_name: "Plan" };
    expect(code(() => planFileUnfiled([named, note("p", "Inbox/plan")], [], [], "Inbox"))).toBe(
      "conflict",
    );
  });

  it("refuses filing two notes that keep the same name", () => {
    const one = { ...note("u", null), unfiled_name: "Plan" };
    const two = { ...note("v", null), unfiled_name: "plan" };
    expect(code(() => planFileUnfiled([one, two], [], [], "Inbox"))).toBe("conflict");
  });
});

describe("planMoveRules", () => {
  const moving = (
    rules: ReadonlyArray<ReturnType<typeof rule>>,
    from: string,
    to: string,
    kind: "folder" | "file" = "folder",
  ) => planMoveRules(rules, from, to, kind);

  it("an item with its own level keeps it, moved anywhere readable", () => {
    const rules = [rule("a", "trusted"), rule("open", "shared")];
    expect(moving(rules, "a", "open/a")).toEqual({
      rules: [rule("open", "shared"), rule("open/a", "trusted")],
      effect: null,
    });
  });

  it("an item with its own level keeps it, moved to the top level", () => {
    const rules = [rule("box", "shared"), rule("box/a", "trusted")];
    expect(moving(rules, "box/a", "a").effect).toBeNull();
    expect(moving(rules, "box/a", "a").rules).toContainEqual(rule("a", "trusted"));
  });

  it("an item with its own level becomes private inside something private", () => {
    const rules = [rule("a", "shared"), rule("a/in", "trusted"), rule("a/no", "private")];
    const plan = moving(rules, "a", "diary/a");
    expect(plan.effect).toBe("now-private");
    // Nothing inside stays open either; a private exception is harmless.
    expect(plan.rules).toEqual([rule("diary/a/no", "private")]);
  });

  it("an explicitly private parent counts the same as one nobody shared", () => {
    const rules = [rule("box", "shared"), rule("box/closed", "private"), rule("a", "shared")];
    const plan = moving(rules, "a", "box/closed/a");
    expect(plan.effect).toBe("now-private");
    expect(plan.rules).not.toContainEqual(rule("box/closed/a", "shared"));
  });

  it("judges the folder moved into by its own rule, not a note rule on its name", () => {
    const pair = [rule("open", "shared"), rule("open", "private", "file"), rule("a", "shared")];
    for (const rules of [pair, [...pair].reverse()]) {
      const plan = moving(rules, "a", "open/a");
      expect(plan.effect).toBeNull();
      expect(plan.rules).toContainEqual(rule("open/a", "shared"));
    }
  });

  it("a private item stays private moved into something agents can read", () => {
    for (const level of ["shared", "trusted"] as const) {
      const plan = moving([rule("open", level)], "diary", "open/diary");
      expect(plan.effect).toBe("stayed-private");
      expect(plan.rules).toEqual([rule("open", level), rule("open/diary", "private")]);
    }
  });

  it("holds a note the same way, with a note rule", () => {
    const plan = moving([rule("open", "shared")], "diary/n", "open/n", "file");
    expect(plan.effect).toBe("stayed-private");
    expect(plan.rules).toContainEqual(rule("open/n", "private", "file"));
  });

  it("a private item with its own rule stays private, and says so", () => {
    const rules = [rule("open", "shared"), rule("n", "private", "file")];
    const plan = moving(rules, "n", "open/n", "file");
    expect(plan.effect).toBe("stayed-private");
    expect(plan.rules).toEqual([rule("open", "shared"), rule("open/n", "private", "file")]);
  });

  it("holds a note at a private folder's own path, as it was sealed", () => {
    // The folder rule on the note's own path decides the note too.
    const rules = [rule("open", "shared"), rule("top", "trusted"), rule("top/shut", "private")];
    for (const to of ["open/moved", "top/other"]) {
      const plan = moving(rules, "top/shut", to, "file");
      expect(plan.effect).toBe("stayed-private");
      expect(plan.rules).toEqual([...rules, rule(to, "private", "file")]);
    }
  });

  it("a note at an open folder's own path counts as open when it moves", () => {
    const rules = [rule("top/open", "shared")];
    expect(moving(rules, "top/open", "diary/n", "file")).toEqual({
      rules,
      effect: "now-private",
    });
  });

  it("a folder's level ignores a note's rule on its name", () => {
    const rules = [
      rule("open", "shared"),
      rule("top", "trusted"),
      rule("top/n", "private", "file"),
    ];
    expect(moving(rules, "top/n", "open/n").rules).toEqual([
      rule("open", "shared"),
      rule("top", "trusted"),
      rule("open/n", "private", "file"),
    ]);
  });

  it("a private folder moved in keeps what is shared inside it", () => {
    const plan = moving([rule("open", "shared"), rule("d/in", "shared")], "d", "open/d");
    expect(plan.rules).toEqual(
      expect.arrayContaining([rule("open/d", "private"), rule("open/d/in", "shared")]),
    );
  });

  it("an inheriting item takes its new parent's level", () => {
    const rules = [rule("s", "shared"), rule("s2", "shared"), rule("t", "trusted")];
    expect(moving(rules, "s/n", "s2/n", "file")).toEqual({ rules, effect: null });
    expect(moving(rules, "t/n", "s/n", "file")).toEqual({ rules, effect: null });
    expect(moving(rules, "s/n", "t/n", "file")).toEqual({ rules, effect: "now-trusted" });
    expect(moving(rules, "s/n", "diary/n", "file")).toEqual({ rules, effect: "now-private" });
    expect(moving(rules, "s/n", "n", "file")).toEqual({ rules, effect: "now-private" });
  });

  it("a private folder moved within private drops what was shared inside, and says so", () => {
    const plan = moving([rule("d/in", "shared", "file")], "d", "archive/d");
    expect(plan.effect).toBe("inside-now-private");
    expect(plan.rules).toEqual([]);
  });

  it("nothing to say for a private item moved within private", () => {
    expect(moving([], "d", "archive/d")).toEqual({ rules: [], effect: null });
  });

  it("a rename changes nothing, even in a private folder", () => {
    const rules = [rule("d/n", "shared", "file")];
    expect(moving(rules, "d/n", "d/m", "file")).toEqual({
      rules: [rule("d/m", "shared", "file")],
      effect: null,
    });
    expect(moving([rule("a", "shared")], "a", "b")).toEqual({
      rules: [rule("b", "shared")],
      effect: null,
    });
  });
});

describe("a note at a private folder's own path", () => {
  const rules = [rule("open", "shared"), rule("top", "trusted"), rule("top/shut", "private")];
  const notes = [note("n", "top/shut"), note("m", "top/m")];
  // The level sealing gives a note at `path`.
  const levelOf = (next: ReadonlyArray<FolderSetting>, path: string) =>
    resolveAccess(path, rulesFrom(next));

  it("stays private when the note moves", () => {
    const plan = planNoteMoveRules(rules, notes, "n", "top/shut", "open/moved");
    expect(plan.effect).toBe("stayed-private");
    expect(levelOf(plan.rules, "open/moved")).toBe("private");
  });

  it("stays private when the folder, or one around it, moves", () => {
    for (const [from, to, at] of [
      ["top/shut", "open/shut", "open/shut"],
      ["top", "open/top", "open/top/shut"],
    ] as const) {
      expect(levelOf(planFolderMoveRules(rules, notes, from, to).rules, at)).toBe("private");
    }
  });

  it("stays private when it is renamed off a path it shared", () => {
    const twins = [note("a", "top/shut"), note("b", "top/shut")];
    const renamed = new Map([["b", "top/shut 2"]]);
    const next = holdNotesPrivate(
      rules,
      carryNoteRules(rules, twins, renamed),
      twins.filter((n) => renamed.has(n.note_id)),
      (n) => renamed.get(n.note_id) ?? n.path,
    );
    expect(levelOf(next, "top/shut 2")).toBe("private");
  });
});

describe("a folder moved beside a same-named note with its own level", () => {
  // Folder `x` has no level of its own; the note `x` beside it does. The note
  // moves with the folder, so its rule lands on the folder's new key.
  const levelOf = (next: ReadonlyArray<FolderSetting>, path: string, kind?: "folder") =>
    resolveAccess(path, rulesFrom(next), kind);
  const bridgePaths = (next: ReadonlyArray<FolderSetting>) =>
    rulesForBridges(next)
      .map((r) => r.folder_path)
      .sort();
  const inside = [note("named", "x"), note("inner", "x/a"), note("deep", "x/sub/b")];

  it("keeps a private note and the folder private with one folder rule, naming nothing inside", () => {
    const rules = [rule("open", "shared"), rule("x", "private", "file")];
    const plan = planFolderMoveRules(rules, inside, "x", "open/x");
    expect(plan.rules).toEqual([rule("open", "shared"), rule("open/x", "private")]);
    expect(levelOf(plan.rules, "open/x")).toBe("private");
    expect(levelOf(plan.rules, "open/x", "folder")).toBe("private");
    expect(plan.effect).toBe("stayed-private");
    expect(bridgePaths(plan.rules)).toEqual(["open", "open/x"]);
  });

  it("narrows a shared or trusted note to private, keeping the folder private with one rule", () => {
    for (const level of ["shared", "trusted"] as const) {
      for (const parent of ["shared", "trusted"] as const) {
        const rules = [rule("open", parent), rule("x", level, "file")];
        const plan = planFolderMoveRules(rules, inside, "x", "open/x");
        // One key, one rule: the folder's private level, which decides the note too.
        expect(plan.rules).toEqual([rule("open", parent), rule("open/x", "private")]);
        expect(levelOf(plan.rules, "open/x")).toBe("private");
        expect(levelOf(plan.rules, "open/x", "folder")).toBe("private");
        expect(levelOf(plan.rules, "open/x/a")).toBe("private");
        expect(levelOf(plan.rules, "open/x/sub/b")).toBe("private");
        // Bridges learn no name they did not know: nothing inside is named.
        expect(bridgePaths(plan.rules)).toEqual(["open", "open/x"]);
        expect(plan.effect).toBe("note-now-private");
      }
    }
  });

  it("narrows the note even when nothing is inside the folder", () => {
    const plan = planFolderMoveRules(
      [rule("open", "shared"), rule("x", "shared", "file")],
      [note("named", "x")],
      "x",
      "open/x",
    );
    expect(plan).toEqual({
      rules: [rule("open", "shared"), rule("open/x", "private")],
      effect: "note-now-private",
    });
  });

  it("leaves a subfolder's own same-named note as it was, inside the private folder", () => {
    const rules = [
      rule("open", "shared"),
      rule("x", "shared", "file"),
      rule("x/s", "shared", "file"),
    ];
    const notes = [note("named", "x"), note("sub", "x/s"), note("in", "x/s/c")];
    const plan = planFolderMoveRules(rules, notes, "x", "open/x");
    expect(levelOf(plan.rules, "open/x")).toBe("private");
    expect(levelOf(plan.rules, "open/x/s")).toBe("shared");
    expect(levelOf(plan.rules, "open/x/s/c")).toBe("private");
    expect(plan.effect).toBe("note-now-private");
  });

  it("leaves what is open inside open", () => {
    const rules = [rule("open", "shared"), rule("x", "shared", "file"), rule("x/in", "trusted")];
    const notes = [note("named", "x"), note("in", "x/in/n"), note("shut", "x/n")];
    const plan = planFolderMoveRules(rules, notes, "x", "open/x");
    expect(levelOf(plan.rules, "open/x/in/n")).toBe("trusted");
    expect(levelOf(plan.rules, "open/x/n")).toBe("private");
  });

  it("is a move the folder planner accepts", () => {
    const rules = [rule("open", "shared"), rule("x", "shared", "file")];
    const notes = [note("named", "x"), note("inner", "x/a")];
    const plan = planFolderMove(notes, [folder("open"), folder("x")], rules, "x", "open/x");
    expect(plan.notePaths).toEqual(
      new Map([
        ["named", "open/x"],
        ["inner", "open/x/a"],
      ]),
    );
    expect(levelOf(plan.rules, "open/x")).toBe("private");
    expect(levelOf(plan.rules, "open/x/a")).toBe("private");
  });

  it("still holds the folder itself where no note rule is in the way", () => {
    const rules = [rule("open", "shared")];
    const plan = planFolderMoveRules(
      rules,
      [note("named", "x"), note("inner", "x/a")],
      "x",
      "open/x",
    );
    expect(plan.effect).toBe("stayed-private");
    expect(plan.rules).toEqual([rule("open", "shared"), rule("open/x", "private")]);
  });

  it("still refuses when the note rule at the new key did not come with the folder", () => {
    // A folder with its own private level, onto a key a stale note rule holds:
    // letting the folder open up there would widen a level the person set.
    const rules = [rule("p", "shared"), rule("p/x", "private"), rule("p/y", "shared", "file")];
    expect(code(() => planFolderMoveRules(rules, [], "p/x", "p/y"))).toBe("conflict");
  });
});

describe("a restore where a folder and a note of one name meet", () => {
  // One key holds one rule, and a folder rule decides the note on its key too.
  // Where one of the two is private, a private folder rule takes the key and
  // the open one narrows to private, named so the screen can say so.
  const now = "2026-10-10T00:00:00Z";
  const levelOf = (next: ReadonlyArray<FolderSetting>, path: string, kind?: "folder") =>
    resolveAccess(path, rulesFrom(next), kind);
  const bridgePaths = (next: ReadonlyArray<FolderSetting>) =>
    rulesForBridges(next)
      .map((r) => r.folder_path)
      .sort();
  const trashed = (path: string, kept: ReadonlyArray<FolderSetting>): Folder => ({
    folder_path: path,
    deleted_at: now,
    trashed_rules: kept,
  });

  describe("restoring a folder", () => {
    it("narrows a shared folder to private beside a private note of its name", () => {
      // The note has no rule: at the top level it is private by default.
      const plan = planFolderRestore(
        [note("named", "x"), note("inner", "x/a", now)],
        [trashed("x", [rule("x", "shared")])],
        [],
        "x",
      );
      expect(plan.rules).toEqual([rule("x", "private")]);
      expect(levelOf(plan.rules, "x")).toBe("private");
      expect(levelOf(plan.rules, "x", "folder")).toBe("private");
      expect(levelOf(plan.rules, "x/a")).toBe("private");
      expect(plan.narrowed).toEqual([{ path: "x", effect: "folder-now-private" }]);
      expect(bridgePaths(plan.rules)).toEqual([]);
    });

    it("narrows a shared or trusted folder beside a note held private by its own rule", () => {
      for (const level of ["shared", "trusted"] as const) {
        const plan = planFolderRestore(
          [note("named", "p/x"), note("inner", "p/x/a", now)],
          [trashed("p/x", [rule("p/x", level)])],
          [rule("p", "shared"), rule("p/x", "private", "file")],
          "p/x",
        );
        expect(plan.rules).toEqual([rule("p", "shared"), rule("p/x", "private")]);
        expect(levelOf(plan.rules, "p/x", "folder")).toBe("private");
        expect(levelOf(plan.rules, "p/x/a")).toBe("private");
        expect(plan.narrowed).toEqual([{ path: "p/x", effect: "folder-now-private" }]);
        // The note's private rule already named the key to bridges.
        expect(bridgePaths(plan.rules)).toEqual(["p", "p/x"]);
      }
    });

    it("keeps a private folder private beside a shared note, which narrows", () => {
      const plan = planFolderRestore(
        [note("named", "p/x"), note("inner", "p/x/a", now)],
        [trashed("p/x", [rule("p/x", "private")])],
        [rule("p", "shared"), rule("p/x", "shared", "file")],
        "p/x",
      );
      expect(plan.rules).toEqual([rule("p", "shared"), rule("p/x", "private")]);
      expect(levelOf(plan.rules, "p/x")).toBe("private");
      expect(levelOf(plan.rules, "p/x", "folder")).toBe("private");
      expect(levelOf(plan.rules, "p/x/a")).toBe("private");
      expect(plan.narrowed).toEqual([{ path: "p/x", effect: "note-now-private" }]);
      expect(bridgePaths(plan.rules)).toEqual(["p", "p/x"]);
    });

    it("narrows nothing when both are private", () => {
      const plan = planFolderRestore(
        [note("named", "p/x"), note("inner", "p/x/a", now)],
        [trashed("p/x", [rule("p/x", "private")])],
        [rule("p", "shared"), rule("p/x", "private", "file")],
        "p/x",
      );
      expect(plan.rules).toEqual([rule("p", "shared"), rule("p/x", "private")]);
      expect(levelOf(plan.rules, "p/x/a")).toBe("private");
      expect(plan.narrowed).toEqual([]);
    });

    it("narrows nothing when both are open at the same level", () => {
      // One folder rule at the level they share: each keeps the level it had.
      for (const parent of ["shared", "trusted"] as const) {
        const plan = planFolderRestore(
          [note("named", "p/x"), note("inner", "p/x/a", now)],
          [trashed("p/x", [rule("p/x", "shared")])],
          [rule("p", parent), rule("p/x", "shared", "file")],
          "p/x",
        );
        expect(plan.rules).toEqual([rule("p", parent), rule("p/x", "shared")]);
        expect(levelOf(plan.rules, "p/x")).toBe("shared");
        expect(levelOf(plan.rules, "p/x", "folder")).toBe("shared");
        expect(levelOf(plan.rules, "p/x/a")).toBe("shared");
        expect(plan.narrowed).toEqual([]);
      }
    });

    it("narrows nothing on a plain restore", () => {
      const plan = planFolderRestore(
        [note("inner", "x/a", now)],
        [trashed("x", [rule("x", "shared")])],
        [],
        "x",
      );
      expect(plan.rules).toEqual([rule("x", "shared")]);
      expect(plan.narrowed).toEqual([]);
    });
  });

  describe("restoring a note", () => {
    const restoring = (before: "private" | "shared", own?: "private" | "shared") => [
      { note_id: "named", path: "x", before, ...(own ? { own } : {}) },
    ];
    const notes = [note("named", "x", now), note("inner", "x/a")];

    it("narrows a shared folder to private when a private note of its name comes back", () => {
      for (const own of [undefined, "private"] as const) {
        const plan = planNotesRestore([rule("x", "shared")], notes, restoring("private", own));
        expect(plan.rules).toEqual([rule("x", "private")]);
        expect(levelOf(plan.rules, "x")).toBe("private");
        expect(levelOf(plan.rules, "x/a")).toBe("private");
        expect(plan.narrowed).toEqual([{ path: "x", effect: "folder-now-private" }]);
        expect(bridgePaths(plan.rules)).toEqual([]);
      }
    });

    it("narrows a shared note to private when a private folder of its name holds the key", () => {
      for (const own of [undefined, "shared"] as const) {
        const plan = planNotesRestore(
          [rule("p", "shared"), rule("p/x", "private")],
          [note("named", "p/x", now), note("inner", "p/x/a")],
          [{ note_id: "named", path: "p/x", before: "shared", ...(own ? { own } : {}) }],
        );
        expect(plan.rules).toEqual([rule("p", "shared"), rule("p/x", "private")]);
        expect(levelOf(plan.rules, "p/x")).toBe("private");
        expect(plan.narrowed).toEqual([{ path: "p/x", effect: "note-now-private" }]);
      }
    });

    it("says it once when two open notes of one name come back onto a private folder", () => {
      const plan = planNotesRestore(
        [rule("x", "private")],
        [note("a", "x", now), note("b", "x", now)],
        [
          { note_id: "a", path: "x", before: "shared" },
          { note_id: "b", path: "x", before: "shared" },
        ],
      );
      expect(plan.narrowed).toEqual([{ path: "x", effect: "note-now-private" }]);
    });

    it("narrows nothing when an open note comes back under a private parent", () => {
      // Only a folder of the note's own name is a clash; a parent is not.
      const plan = planNotesRestore(
        [rule("p", "private")],
        [note("named", "p/x", now)],
        [{ note_id: "named", path: "p/x", before: "shared" }],
      );
      expect(plan.narrowed).toEqual([]);
    });

    it("narrows nothing when both are private, or both open", () => {
      const shut = planNotesRestore([rule("x", "private")], notes, restoring("private"));
      expect(shut).toEqual({ rules: [rule("x", "private")], narrowed: [] });
      const open = planNotesRestore([rule("x", "shared")], notes, restoring("shared", "shared"));
      expect(open).toEqual({ rules: [rule("x", "shared")], narrowed: [] });
    });
  });
});

describe("a restore where a folder and a note of one name meet at two open levels", () => {
  // Shared and Trusted both let agents read, but Trusted lets their changes
  // land without review. Where the two meet on one key the stricter one wins,
  // under one folder rule, and the wider one is named so the screen can say so.
  const now = "2026-10-10T00:00:00Z";
  const levelOf = (next: ReadonlyArray<FolderSetting>, path: string, kind?: "folder") =>
    resolveAccess(path, rulesFrom(next), kind);
  const bridgePaths = (next: ReadonlyArray<FolderSetting>) =>
    rulesForBridges(next)
      .map((r) => r.folder_path)
      .sort();
  const trashed = (path: string, kept: ReadonlyArray<FolderSetting>): Folder => ({
    folder_path: path,
    deleted_at: now,
    trashed_rules: kept,
  });

  describe("restoring a folder", () => {
    it("keeps a shared folder shared beside a trusted note of its name, which narrows", () => {
      // The issue's first case: the folder used to take its trusted parent's level.
      const plan = planFolderRestore(
        [note("named", "p/x"), note("inner", "p/x/a", now)],
        [trashed("p/x", [rule("p/x", "shared")])],
        [rule("p", "trusted"), rule("p/x", "trusted", "file")],
        "p/x",
      );
      expect(plan.rules).toEqual([rule("p", "trusted"), rule("p/x", "shared")]);
      expect(levelOf(plan.rules, "p/x", "folder")).toBe("shared");
      expect(levelOf(plan.rules, "p/x")).toBe("shared");
      expect(levelOf(plan.rules, "p/x/a")).toBe("shared");
      expect(plan.narrowed).toEqual([{ path: "p/x", effect: "note-now-shared" }]);
      expect(bridgePaths(plan.rules)).toEqual(["p", "p/x"]);
    });

    it("narrows a trusted folder to shared beside a note with its own shared level", () => {
      // The issue's second case: the note keeps shared, and so does the folder.
      for (const parent of ["shared", "trusted"] as const) {
        const plan = planFolderRestore(
          [note("named", "p/x"), note("inner", "p/x/a", now)],
          [trashed("p/x", [rule("p/x", "trusted")])],
          [rule("p", parent), rule("p/x", "shared", "file")],
          "p/x",
        );
        expect(plan.rules).toEqual([rule("p", parent), rule("p/x", "shared")]);
        expect(levelOf(plan.rules, "p/x")).toBe("shared");
        expect(levelOf(plan.rules, "p/x", "folder")).toBe("shared");
        expect(levelOf(plan.rules, "p/x/a")).toBe("shared");
        expect(plan.narrowed).toEqual([{ path: "p/x", effect: "folder-now-shared" }]);
        expect(bridgePaths(plan.rules)).toEqual(["p", "p/x"]);
      }
    });

    it("narrows a trusted folder to shared beside a live note shared by its parent", () => {
      // No rule on the note's key: the folder's rule would decide it, so the
      // note would become trusted while live.
      const plan = planFolderRestore(
        [note("named", "p/x"), note("inner", "p/x/a", now)],
        [trashed("p/x", [rule("p/x", "trusted")])],
        [rule("p", "shared")],
        "p/x",
      );
      expect(plan.rules).toEqual([rule("p", "shared"), rule("p/x", "shared")]);
      expect(levelOf(plan.rules, "p/x")).toBe("shared");
      expect(levelOf(plan.rules, "p/x", "folder")).toBe("shared");
      expect(plan.narrowed).toEqual([{ path: "p/x", effect: "folder-now-shared" }]);
      expect(bridgePaths(plan.rules)).toEqual(["p", "p/x"]);
    });

    it("holds a live note made inside since the trash at the level it had", () => {
      // p/x/new took shared from p while p/x was in the trash. The folder's
      // kept trusted rule comes back, but the live note does not widen.
      const plan = planFolderRestore(
        [note("new", "p/x/new"), note("inner", "p/x/a", now)],
        [trashed("p/x", [rule("p/x", "trusted")])],
        [rule("p", "shared")],
        "p/x",
      );
      expect(levelOf(plan.rules, "p/x", "folder")).toBe("trusted");
      expect(levelOf(plan.rules, "p/x/a")).toBe("trusted");
      expect(levelOf(plan.rules, "p/x/new")).toBe("shared");
      expect(plan.rules).toEqual([
        rule("p", "shared"),
        rule("p/x", "trusted"),
        rule("p/x/new", "shared", "file"),
      ]);
      expect(plan.narrowed).toEqual([]);
    });

    it("says so when a live note of the folder's name narrows to the folder's level", () => {
      // No rule on the note's key: it took its level from its parent, and the
      // folder's kept rule now decides it.
      for (const [kept, parent] of [
        ["shared", "trusted"],
        ["private", "shared"],
      ] as const) {
        const plan = planFolderRestore(
          [note("named", "p/x")],
          [trashed("p/x", [rule("p/x", kept)])],
          [rule("p", parent)],
          "p/x",
        );
        expect(plan.rules).toEqual([rule("p", parent), rule("p/x", kept)]);
        expect(levelOf(plan.rules, "p/x")).toBe(kept);
        expect(plan.narrowed).toEqual([{ path: "p/x", effect: `note-now-${kept}` }]);
      }
    });

    it("names a note that narrowed once, not again for the live note", () => {
      const plan = planFolderRestore(
        [note("named", "p/x")],
        [trashed("p/x", [rule("p/x", "shared")])],
        [rule("p", "trusted"), rule("p/x", "trusted", "file")],
        "p/x",
      );
      expect(plan.narrowed).toEqual([{ path: "p/x", effect: "note-now-shared" }]);
    });

    it("leaves a trusted folder trusted when the note of its name was trusted already", () => {
      const plan = planFolderRestore(
        [note("named", "p/x")],
        [trashed("p/x", [rule("p/x", "trusted")])],
        [rule("p", "trusted")],
        "p/x",
      );
      expect(plan.rules).toEqual([rule("p", "trusted"), rule("p/x", "trusted")]);
      expect(plan.narrowed).toEqual([]);
    });
  });

  describe("restoring a note", () => {
    it("narrows a trusted folder to shared when a shared note of its name comes back", () => {
      for (const own of [undefined, "shared"] as const) {
        const plan = planNotesRestore(
          [rule("p", "shared"), rule("p/x", "trusted")],
          [note("named", "p/x", now), note("inner", "p/x/a")],
          [{ note_id: "named", path: "p/x", before: "shared", ...(own ? { own } : {}) }],
        );
        expect(plan.rules).toEqual([rule("p", "shared"), rule("p/x", "shared")]);
        expect(levelOf(plan.rules, "p/x")).toBe("shared");
        expect(levelOf(plan.rules, "p/x/a")).toBe("shared");
        expect(plan.narrowed).toEqual([{ path: "p/x", effect: "folder-now-shared" }]);
        expect(bridgePaths(plan.rules)).toEqual(["p", "p/x"]);
      }
    });

    it("narrows a trusted note to shared when a shared folder of its name holds the key", () => {
      for (const own of [undefined, "trusted"] as const) {
        const plan = planNotesRestore(
          [rule("p", "trusted"), rule("p/x", "shared")],
          [note("named", "p/x", now), note("inner", "p/x/a")],
          [{ note_id: "named", path: "p/x", before: "trusted", ...(own ? { own } : {}) }],
        );
        expect(plan.rules).toEqual([rule("p", "trusted"), rule("p/x", "shared")]);
        expect(levelOf(plan.rules, "p/x")).toBe("shared");
        expect(plan.narrowed).toEqual([{ path: "p/x", effect: "note-now-shared" }]);
      }
    });

    it("narrows nothing when the note and the folder of its name share a level", () => {
      for (const level of ["shared", "trusted"] as const) {
        const rules = [rule("p", "shared"), rule("p/x", level)];
        const plan = planNotesRestore(
          rules,
          [note("named", "p/x", now)],
          [{ note_id: "named", path: "p/x", before: level }],
        );
        expect(plan).toEqual({ rules, narrowed: [] });
      }
    });

    it("names one path once, at the stricter level, when two notes there come back", () => {
      const plan = planNotesRestore(
        [rule("x", "trusted")],
        [note("a", "x", now), note("b", "x", now)],
        [
          { note_id: "a", path: "x", before: "shared" },
          { note_id: "b", path: "x", before: "private" },
        ],
      );
      expect(plan.rules).toEqual([rule("x", "private")]);
      expect(plan.narrowed).toEqual([{ path: "x", effect: "folder-now-private" }]);
    });

    it("narrows nothing when a shared note comes back under a trusted parent", () => {
      // Only a folder of the note's own name is a clash; a parent is not.
      const rules = [rule("p", "trusted")];
      const plan = planNotesRestore(
        rules,
        [note("named", "p/x", now)],
        [{ note_id: "named", path: "p/x", before: "shared" }],
      );
      expect(plan).toEqual({ rules, narrowed: [] });
    });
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
    // Held already by both, each is changed alone.
    const both = withKeptPrivate([rule("work/report", "shared")], ["work/report"]);
    expect(setRule(both, "work/report", "folder", null)).toEqual([
      rule("work/report", "private", "file"),
    ]);
    expect(setRule(both, "work/report", "file", null)).toEqual([rule("work/report", "shared")]);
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

  it("names no private note, and a folder that holds one reads as any other", () => {
    expect(
      rulesForBridges([
        rule("work", "shared"),
        rule("work/x", "private", "file"),
        rule("capture", "trusted"),
        rule("capture/deep", "trusted"),
        rule("capture/deep/x", "private", "file"),
        rule("capture/diary", "private"),
        rule("capture/diary/x", "private", "file"),
        rule("top", "private", "file"),
      ]),
    ).toEqual([
      rule("work", "shared"),
      rule("capture", "trusted"),
      rule("capture/deep", "trusted"),
      rule("capture/diary", "private"),
    ]);
  });
});

describe("carryNoteRules", () => {
  it("copies the shared path's note rule to each renamed note, kept at the old path", () => {
    const rules = [rule("work", "trusted"), rule("work/plan", "shared", "file")];
    const notes = [note("a", "work/plan"), note("b", "work/plan")];
    expect(carryNoteRules(rules, notes, new Map([["b", "work/plan 2"]]))).toEqual([
      ...rules,
      rule("work/plan 2", "shared", "file"),
    ]);
  });

  it("moves the rule when no live note is left at the exact old path", () => {
    // Rules match case exactly: the rule on "work/Plan" was only ever b's.
    const rules = [rule("work", "trusted"), rule("work/Plan", "shared", "file")];
    const notes = [note("a", "work/plan"), note("b", "work/Plan")];
    expect(carryNoteRules(rules, notes, new Map([["b", "work/Plan 2"]]))).toEqual([
      rule("work", "trusted"),
      rule("work/Plan 2", "shared", "file"),
    ]);
  });

  it("keeps a rule already at the new path, and leaves notes without a rule alone", () => {
    const rules = [rule("work/plan", "shared", "file"), rule("work/plan 2", "private", "file")];
    const notes = [note("a", "work/plan"), note("b", "work/plan"), note("c", "x")];
    expect(
      carryNoteRules(
        rules,
        notes,
        new Map([
          ["b", "work/plan 2"],
          ["c", "x 2"],
        ]),
      ),
    ).toEqual(rules);
  });
});
