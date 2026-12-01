import { describe, expect, it } from "vitest";
import { editingSessions } from "@/lib/notes/history";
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
