import { describe, expect, it } from "vitest";
import { purgeSteps, rowsGoingWith } from "@/lib/notes/trash";
import type { TrashItem } from "@/lib/notes/tree";

const at = "2026-10-10T00:00:00Z";
const folder = (path: string): TrashItem => ({
  kind: "folder",
  path,
  name: path.split("/").pop() ?? path,
  deleted_at: at,
});
const note = (note_id: string, path: string | null): TrashItem => ({
  kind: "note",
  note_id,
  name: note_id,
  path,
  deleted_at: at,
});

describe("rowsGoingWith", () => {
  const bin = [
    folder("work"),
    folder("work/sub"),
    note("a", "work/a"),
    note("b", "work/sub/b"),
    note("c", "worker/c"),
    note("d", null),
  ];

  it("takes a folder row with every row at or under its path, and nothing beside it", () => {
    expect(rowsGoingWith(bin, folder("work")).map((t) => t.path)).toEqual([
      "work",
      "work/sub",
      "work/a",
      "work/sub/b",
    ]);
  });

  it("takes a note row alone", () => {
    const only = bin[2] as TrashItem;
    expect(rowsGoingWith(bin, only)).toEqual([only]);
  });
});

describe("purgeSteps", () => {
  it("asks each outermost folder once for the rows under it, then each note left", () => {
    const steps = purgeSteps([
      note("top", null),
      folder("work/sub"),
      note("a", "work/a"),
      folder("work"),
      note("b", "work/sub/b"),
      folder("other"),
      note("c", "worker/c"),
    ]);
    expect(steps).toEqual([
      { kind: "folder", path: "work", notes: ["a", "b"], count: 4 },
      { kind: "folder", path: "other", notes: [], count: 1 },
      { kind: "note", noteId: "top", count: 1 },
      { kind: "note", noteId: "c", count: 1 },
    ]);
    // Every row is counted exactly once.
    expect(steps.reduce((n, s) => n + s.count, 0)).toBe(7);
  });

  it("has nothing to do for an empty bin", () => {
    expect(purgeSteps([])).toEqual([]);
  });
});
