import { describe, expect, it } from "vitest";
import type { FolderSetting } from "@/lib/api/types";
import {
  defaultStamp,
  occupiedBy,
  previewStamps,
  type StampContext,
} from "@/lib/folders/default-stamp";

const ctx = ({
  rules = [],
  notePaths = [],
  folderPaths = [],
  placesUnknown = false,
}: {
  rules?: ReadonlyArray<FolderSetting>;
  notePaths?: ReadonlyArray<string>;
  folderPaths?: ReadonlyArray<string>;
  placesUnknown?: boolean;
} = {}): StampContext => ({
  rules,
  occupied: occupiedBy([...notePaths, ...folderPaths]),
  placesUnknown,
});
const rule = (
  folder_path: string,
  access: FolderSetting["access"],
  kind: FolderSetting["kind"] = "folder",
): FolderSetting => ({ folder_path, access, kind });

describe("defaultStamp", () => {
  it("stamps nothing while the default is private", () => {
    expect(defaultStamp({ path: "idea", kind: "file" }, "private", ctx())).toBeNull();
  });

  it("gives a new top-level note a rule of its own at the default", () => {
    expect(defaultStamp({ path: "idea", kind: "file" }, "shared", ctx())).toEqual({
      folder_path: "idea",
      kind: "file",
      access: "shared",
    });
  });

  it("stamps nothing inside a folder a rule covers, whatever its level", () => {
    for (const access of ["private", "shared", "trusted"] as const) {
      const c = ctx({ rules: [rule("work", access)], notePaths: ["work/old"] });
      expect(defaultStamp({ path: "work/new", kind: "file" }, "trusted", c)).toBeNull();
      expect(defaultStamp({ path: "work/sub", kind: "folder" }, "trusted", c)).toBeNull();
    }
  });

  it("a note in a private folder stays private whatever the default", () => {
    const c = ctx({ rules: [rule("diary", "private")] });
    expect(defaultStamp({ path: "diary/today", kind: "file" }, "shared", c)).toBeNull();
  });

  it("stamps the topmost folder the note brings with it", () => {
    expect(defaultStamp({ path: "proj/a/b", kind: "file" }, "trusted", ctx())).toEqual({
      folder_path: "proj",
      kind: "folder",
      access: "trusted",
    });
  });

  it("with noteOnly, gives the note its own rule rather than the new folder's", () => {
    expect(
      defaultStamp({ path: "agent/idea", kind: "file" }, "trusted", ctx(), { noteOnly: true }),
    ).toEqual(rule("agent/idea", "trusted", "file"));
    expect(
      defaultStamp(
        { path: "work/idea", kind: "file" },
        "trusted",
        ctx({ rules: [rule("work", "private")] }),
        {
          noteOnly: true,
        },
      ),
    ).toBeNull();
  });

  it("never stamps a folder that already holds notes, live or trashed, or was made before", () => {
    const place = { path: "old/new", kind: "file" } as const;
    const own = { folder_path: "old/new", kind: "file", access: "shared" };
    expect(defaultStamp(place, "shared", ctx({ notePaths: ["old/kept"] }))).toEqual(own);
    expect(defaultStamp(place, "shared", ctx({ folderPaths: ["old"] }))).toEqual(own);
    expect(defaultStamp(place, "shared", ctx({ folderPaths: ["old/inner"] }))).toEqual(own);
    // Below one that exists, the first that does not is the one stamped.
    expect(
      defaultStamp({ path: "old/fresh/x", kind: "file" }, "shared", ctx({ notePaths: ["old/a"] })),
    ).toEqual({ folder_path: "old/fresh", kind: "folder", access: "shared" });
  });

  it("stamps no folder when a note's place cannot be read", () => {
    expect(
      defaultStamp({ path: "proj/a", kind: "file" }, "shared", ctx({ placesUnknown: true })),
    ).toEqual({ folder_path: "proj/a", kind: "file", access: "shared" });
    expect(
      defaultStamp({ path: "proj", kind: "folder" }, "shared", ctx({ placesUnknown: true })),
    ).toBeNull();
  });

  it("stamps a new folder, and nothing for one that is already there", () => {
    expect(defaultStamp({ path: "plans", kind: "folder" }, "shared", ctx())).toEqual({
      folder_path: "plans",
      kind: "folder",
      access: "shared",
    });
    expect(
      defaultStamp({ path: "plans", kind: "folder" }, "shared", ctx({ notePaths: ["plans/a"] })),
    ).toBeNull();
  });

  it("a note rule on a folder's name does not cover the folder", () => {
    const c = ctx({ rules: [rule("plans", "private", "file")], notePaths: ["plans"] });
    expect(defaultStamp({ path: "plans/a", kind: "file" }, "shared", c)).toEqual({
      folder_path: "plans/a",
      kind: "file",
      access: "shared",
    });
  });
});

describe("previewStamps", () => {
  const none = { shared: 0, trusted: 0 };

  it("counts nothing the default shares while it is private", () => {
    expect(previewStamps(["a", "b/c"], "private", ctx())).toEqual({
      notes: 0,
      folders: 0,
      underRules: none,
    });
  });

  it("counts the notes and folders the default shares, and those rules already share", () => {
    const c = ctx({ rules: [rule("work", "shared"), rule("diary", "private")] });
    const paths = ["idea", "proj/a", "proj/sub/b", "proj/sub/c", "work/x", "diary/y", "z/q"];
    // idea (its own rule), proj and z (new folders) with proj/sub under proj.
    expect(previewStamps(paths, "shared", c)).toEqual({
      notes: 5,
      folders: 3,
      underRules: { shared: 1, trusted: 0 },
    });
  });

  it.each([
    { level: "private" as const, why: "the default is private" },
    { level: "shared" as const, why: "the default is shared" },
  ])("counts notes going into shared folders when $why", ({ level }) => {
    const c = ctx({
      rules: [rule("work", "shared"), rule("ops", "trusted"), rule("ops/keep", "private")],
      notePaths: ["work/old"],
    });
    expect(previewStamps(["work/a", "work/b", "ops/c", "ops/keep/d"], level, c)).toEqual({
      notes: 0,
      folders: 0,
      underRules: { shared: 2, trusted: 1 },
    });
  });

  it("counts a note in a folder that is already there by its own rule", () => {
    expect(previewStamps(["old/a", "old/b"], "trusted", ctx({ notePaths: ["old/k"] }))).toEqual({
      notes: 2,
      folders: 0,
      underRules: none,
    });
  });
});
