import { describe, expect, it } from "vitest";
import { extractSectionMarkdown, mergeStructure, sectionCount } from "@/lib/notes/sections";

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

describe("extractSectionMarkdown", () => {
  it("returns null for null structure", () => {
    expect(extractSectionMarkdown("# H\n\nbody", "id-1", null)).toBeNull();
  });

  it("returns null when the requested sectionId isn't in the structure", () => {
    const body = "# Alpha\n\nbody A";
    const structure = mergeStructure(null, body);
    expect(extractSectionMarkdown(body, "id-that-does-not-exist", structure)).toBeNull();
  });

  it("returns the verbatim markdown for a single-section document (heading + body)", () => {
    const body = "# Alpha\n\nbody A";
    const structure = mergeStructure(null, body);
    const id = structure.sections[0]!.id;
    expect(extractSectionMarkdown(body, id, structure)).toBe("# Alpha\n\nbody A");
  });

  it("extracts the correct section in a multi-section document, preserving heading level", () => {
    const body = "# Alpha\n\nA body\n\n## Beta\n\nB body\n\n# Gamma\n\nG body";
    const structure = mergeStructure(null, body);
    const [alpha, beta, gamma] = structure.sections;
    expect(extractSectionMarkdown(body, alpha!.id, structure)).toBe("# Alpha\n\nA body");
    expect(extractSectionMarkdown(body, beta!.id, structure)).toBe("## Beta\n\nB body");
    expect(extractSectionMarkdown(body, gamma!.id, structure)).toBe("# Gamma\n\nG body");
  });

  it("handles a preamble-bearing document (text before the first heading is section 0)", () => {
    // Mirrors parseRawSections: a non-empty preamble becomes section 0
    // with empty heading; index alignment must hold.
    const body = "preamble line\n\n# Alpha\n\nA body";
    const structure = mergeStructure(null, body);
    expect(structure.sections).toHaveLength(2);
    const [preamble, alpha] = structure.sections;
    expect(extractSectionMarkdown(body, preamble!.id, structure)).toBe("preamble line");
    expect(extractSectionMarkdown(body, alpha!.id, structure)).toBe("# Alpha\n\nA body");
  });

  it("drops a leading empty preamble (only the headed sections are indexed)", () => {
    // Leading whitespace before the first heading shouldn't shift indices.
    const body = "\n\n# Alpha\n\nA body";
    const structure = mergeStructure(null, body);
    expect(structure.sections).toHaveLength(1);
    expect(extractSectionMarkdown(body, structure.sections[0]!.id, structure)).toBe(
      "# Alpha\n\nA body",
    );
  });

  it("returns null on heading-text drift (structure built from a different body)", () => {
    // Structure says section 0 is "Alpha" but the body we have says
    // "Beta" at that position. Without the drift guard the function
    // would silently return Beta's content; with it, the caller gets
    // null and surfaces section_missing.
    const oldBody = "# Alpha\n\nold body";
    const structure = mergeStructure(null, oldBody);
    const newBody = "# Beta\n\nnew body";
    expect(extractSectionMarkdown(newBody, structure.sections[0]!.id, structure)).toBeNull();
  });

  it("returns null when structure claims a heading but the body has none at that position", () => {
    const structure = mergeStructure(null, "# Alpha\n\nA");
    const bodyWithNoHeading = "just prose, no heading";
    expect(
      extractSectionMarkdown(bodyWithNoHeading, structure.sections[0]!.id, structure),
    ).toBeNull();
  });

  it("tolerates case + whitespace variation in the heading text (matches mergeStructure's hashing)", () => {
    // mergeStructure normalises heading text for its match; the drift
    // guard does the same so cosmetic edits don't false-positive.
    const oldBody = "# Hello World\n\nbody";
    const structure = mergeStructure(null, oldBody);
    const newBody = "#   hello   world\n\nbody";
    expect(extractSectionMarkdown(newBody, structure.sections[0]!.id, structure)).toBe(
      "#   hello   world\n\nbody",
    );
  });
});
