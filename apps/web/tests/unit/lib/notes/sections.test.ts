import { describe, expect, it } from "vitest";
import { mergeStructure, sectionCount } from "@/lib/notes/sections";

describe("mergeStructure", () => {
  it("assigns ids to a fresh document", () => {
    const s = mergeStructure(null, "# Alpha\n\nfirst para\n\nsecond para\n\n## Bravo\n\nthird");
    expect(s.sections).toHaveLength(2);
    expect(s.sections[0]!.heading).toBe("Alpha");
    expect(s.sections[0]!.paragraphs).toHaveLength(2);
    expect(s.sections[1]!.heading).toBe("Bravo");
    expect(s.sections[1]!.paragraphs).toHaveLength(1);
    expect(s.sections[0]!.id).not.toBe(s.sections[1]!.id);
  });

  it("preserves section ids across a heading rename", () => {
    const before = mergeStructure(null, "# Old name\n\nbody");
    const after = mergeStructure(before, "# Renamed\n\nbody");
    expect(after.sections[0]!.id).toBe(before.sections[0]!.id);
    expect(after.sections[0]!.heading).toBe("Renamed");
    expect(after.sections[0]!.paragraphs[0]!.id).toBe(before.sections[0]!.paragraphs[0]!.id);
  });

  it("preserves paragraph ids across reordering within a section", () => {
    const before = mergeStructure(null, "# H\n\nfirst\n\nsecond\n\nthird");
    const after = mergeStructure(before, "# H\n\nthird\n\nfirst\n\nsecond");
    const byHash = (p: { content_hash: string }) => p.content_hash;
    const beforeIds = new Map(before.sections[0]!.paragraphs.map((p) => [byHash(p), p.id]));
    for (const p of after.sections[0]!.paragraphs) {
      expect(p.id).toBe(beforeIds.get(p.content_hash)!);
    }
  });

  it("mints a fresh id for a paragraph edit (content hash changes)", () => {
    const before = mergeStructure(null, "# H\n\noriginal text");
    const after = mergeStructure(before, "# H\n\nedited text");
    expect(after.sections[0]!.paragraphs[0]!.id).not.toBe(before.sections[0]!.paragraphs[0]!.id);
  });

  it("handles a leading body paragraph with no heading as a single section", () => {
    const s = mergeStructure(null, "just one paragraph, no heading");
    expect(s.sections).toHaveLength(1);
    expect(s.sections[0]!.heading).toBe("");
    expect(s.sections[0]!.paragraphs).toHaveLength(1);
  });

  it("drops a fully-empty preamble", () => {
    const s = mergeStructure(null, "# Only heading");
    expect(s.sections).toHaveLength(1);
    expect(s.sections[0]!.heading).toBe("Only heading");
  });

  it("preserves a section's id when another section is inserted before it", () => {
    const before = mergeStructure(null, "# Alpha\n\nbody-a\n\n# Bravo\n\nbody-b");
    const after = mergeStructure(
      before,
      "# New\n\nbody-n\n\n# Alpha\n\nbody-a\n\n# Bravo\n\nbody-b",
    );
    const alphaBefore = before.sections.find((s) => s.heading === "Alpha")!;
    const alphaAfter = after.sections.find((s) => s.heading === "Alpha")!;
    expect(alphaAfter.id).toBe(alphaBefore.id);
    const bravoBefore = before.sections.find((s) => s.heading === "Bravo")!;
    const bravoAfter = after.sections.find((s) => s.heading === "Bravo")!;
    expect(bravoAfter.id).toBe(bravoBefore.id);
  });

  it("preserves a section's id across heading rename when no text match exists", () => {
    const before = mergeStructure(null, "# Alpha\n\nbody");
    const after = mergeStructure(before, "# Renamed Alpha\n\nbody");
    expect(after.sections[0]!.id).toBe(before.sections[0]!.id);
  });

  it("sectionCount handles null and empty structures", () => {
    expect(sectionCount(null)).toBe(0);
    expect(sectionCount({ sections: [] })).toBe(0);
    expect(sectionCount({ sections: [{ id: "x", heading: "H", paragraphs: [] }] })).toBe(1);
  });
});
