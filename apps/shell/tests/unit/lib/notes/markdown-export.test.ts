/**
 * An export is where people go to get their notes out, so it must never drop
 * one. Two notes at one path (compared ignoring case, as a link and most file
 * systems compare them) would be one file in the zip.
 */

import { unzipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { type ExportNote, exportNotes, zipExport } from "@/lib/notes/markdown-export";

const note = (id: string, path: string, body = id): ExportNote => ({
  id,
  path,
  frontmatter: {},
  body,
});

describe("export of notes that share a path", () => {
  it("writes every note, the first at the path and each extra under the next free name", () => {
    const { files, manifest, renamed } = exportNotes([
      note("a", "work/Plan"),
      note("b", "work/plan"),
      note("c", "work/PLAN"),
    ]);
    expect(files.map((f) => f.path)).toEqual(["work/Plan.md", "work/plan 2.md", "work/PLAN 3.md"]);
    expect(manifest.notes.map((n) => [n.id, n.path])).toEqual([
      ["a", "work/Plan"],
      ["b", "work/plan 2"],
      ["c", "work/PLAN 3"],
    ]);
    expect(renamed).toEqual([
      { id: "b", from: "work/plan", to: "work/plan 2" },
      { id: "c", from: "work/PLAN", to: "work/PLAN 3" },
    ]);
  });

  it("never names an extra after a note that is already in the export", () => {
    const { files, renamed } = exportNotes([
      note("a", "plan"),
      note("b", "plan"),
      note("c", "Plan 2"),
    ]);
    expect(files.map((f) => f.path)).toEqual(["plan.md", "plan 3.md", "Plan 2.md"]);
    expect(renamed).toEqual([{ id: "b", from: "plan", to: "plan 3" }]);
  });

  it("puts every note in the zip", () => {
    const { zip, renamed } = zipExport([note("a", "plan", "first"), note("b", "plan", "second")]);
    const out = unzipSync(zip);
    const text = (name: string) => new TextDecoder().decode(out[name]);
    expect(text("plan.md")).toBe("first");
    expect(text("plan 2.md")).toBe("second");
    expect(renamed).toHaveLength(1);
  });

  it("renames nothing when every path is its own", () => {
    expect(exportNotes([note("a", "a"), note("b", "b")]).renamed).toEqual([]);
  });
});
