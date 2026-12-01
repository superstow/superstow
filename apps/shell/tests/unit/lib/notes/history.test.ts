import { describe, expect, it } from "vitest";
import { editingSessions, withNewest } from "@/lib/notes/history";
import type { NoteVersion } from "@/lib/transport";

const GAP = 10 * 60_000;
const at = (minutes: number): NoteVersion => ({
  snapshotId: `s${minutes}`,
  bodyId: `s${minutes}`,
  createdAt: new Date(Date.UTC(2026, 11, 1, 12, 0) + minutes * 60_000).toISOString(),
  current: false,
});

describe("editingSessions", () => {
  // Minutes after noon of each save, newest first, and the sessions they make.
  it.each([
    ["saves under the gap apart are one session", [30, 25, 21, 12], [["s30", "s25", "s21", "s12"]]],
    [
      "a gap of ten minutes or more starts another",
      [30, 21, 11, 0],
      [["s30", "s21"], ["s11"], ["s0"]],
    ],
    ["a lone save is its own session", [5], [["s5"]]],
    ["no saves, no sessions", [], []],
  ])("%s", (_, minutes, sessions) => {
    const grouped = editingSessions(minutes.map(at), GAP);
    expect(grouped.map((s) => s.map((v) => v.snapshotId))).toEqual(sessions);
  });
});

describe("withNewest", () => {
  const ids = (vs: ReadonlyArray<NoteVersion>) => vs.map((v) => v.snapshotId);

  it("keeps the older pages already read below a fresh first page", () => {
    // Read so far: two pages, 40 down to 10, more below. Saved since: 50.
    const merged = withNewest(
      [at(50), at(40), at(30)],
      "page2",
      [at(40), at(30), at(20), at(10)],
      "page3",
    );
    expect(ids(merged.versions)).toEqual(["s50", "s40", "s30", "s20", "s10"]);
    expect(merged.next).toBe("page3");
  });

  it("takes the fresh page alone when it holds everything", () => {
    const merged = withNewest([at(50), at(40)], null, [at(40), at(30)], "page2");
    expect(ids(merged.versions)).toEqual(["s50", "s40"]);
    expect(merged.next).toBeNull();
  });
});
