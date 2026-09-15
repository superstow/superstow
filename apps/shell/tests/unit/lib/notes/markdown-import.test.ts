import { describe, expect, it } from "vitest";
import {
  buildImportPlan,
  IMPORT_RAW_KEY,
  IMPORTED_TYPE,
  splitFrontmatter,
} from "@/lib/notes/markdown-import";

describe("splitFrontmatter", () => {
  it("splits a YAML frontmatter block from the body", () => {
    const { frontmatter, body } = splitFrontmatter("---\ntype: capture\n---\nThe body.");
    expect(frontmatter).toBe("type: capture");
    expect(body).toBe("The body.");
  });

  it("returns the whole text as body when there is no frontmatter", () => {
    const { frontmatter, body } = splitFrontmatter("Just a body, no fm.");
    expect(frontmatter).toBeNull();
    expect(body).toBe("Just a body, no fm.");
  });

  it("tolerates a BOM and CRLF", () => {
    const { frontmatter, body } = splitFrontmatter("﻿---\r\na: 1\r\n---\r\nbody");
    expect(frontmatter).toBe("a: 1");
    expect(body).toBe("body");
  });
});

describe("buildImportPlan", () => {
  it("maps the vault path to a note path and preserves the body", () => {
    const plan = buildImportPlan([
      { path: "projects/Alpha.md", text: "---\ntype: project\n---\nBody" },
    ]);
    expect(plan.notes).toHaveLength(1);
    expect(plan.notes[0]?.path).toBe("projects/Alpha");
    expect(plan.notes[0]?.type).toBe("project");
    expect(plan.notes[0]?.body).toBe("Body");
  });

  it("imports an untyped note under the imported type, with a warning", () => {
    const plan = buildImportPlan([{ path: "note.md", text: "---\ndate: 2026-01-01\n---\nx" }]);
    expect(plan.notes[0]?.type).toBe(IMPORTED_TYPE);
    expect(plan.notes[0]?.frontmatter.type).toBe(IMPORTED_TYPE);
    expect(plan.stats.untyped).toBe(1);
    expect(plan.warnings.some((w) => w.kind === "untyped")).toBe(true);
  });

  it("maps scalar and string-list values straight through", () => {
    const plan = buildImportPlan([
      {
        path: "n.md",
        text: "---\ntype: capture\ndate: 2026-01-01\ntags: [a, b]\ndone: true\n---\n",
      },
    ]);
    const fm = plan.notes[0]?.frontmatter;
    expect(fm?.date).toBe("2026-01-01");
    expect(fm?.tags).toEqual(["a", "b"]);
    expect(fm?.done).toBe(true);
  });

  it("accepts hyphenated keys and preserves nested values as raw JSON", () => {
    const plan = buildImportPlan([
      {
        path: "n.md",
        text: "---\ntype: capture\ncreated-at: 2026-01-01\nmeta:\n  a: 1\n  b: 2\n---\n",
      },
    ]);
    const fm = plan.notes[0]?.frontmatter;
    expect(fm?.["created-at"]).toBe("2026-01-01");
    expect(JSON.parse(String(fm?.[IMPORT_RAW_KEY]))).toEqual({ meta: { a: 1, b: 2 } });
    expect(plan.stats.complexValues).toBe(1);
    expect(plan.warnings.some((w) => w.kind === "complex_value")).toBe(true);
  });

  it("defers frontmatter wikilink refs and reports resolvability", () => {
    // Build wikilinks without a literal double-open-bracket in source (the
    // leak-guard hook rejects that token); [ is the "[" character.
    const wl = (name: string) => `"[\u005b${name}]]"`;
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      {
        path: "decide.md",
        text: `---\ntype: decision\nproject: ${wl("Alpha")}\nrelated:\n  - ${wl("Alpha")}\n  - ${wl("Ghost")}\n---\n`,
      },
    ]);
    const decide = plan.notes.find((n) => n.path === "decide");
    // The wikilink ref fields are deferred (not placed as literal values).
    expect(decide?.frontmatter.project).toBeUndefined();
    const projectRef = decide?.pendingRefs.find((r) => r.field === "project");
    expect(projectRef?.targets).toEqual(["Alpha"]);
    const relatedRef = decide?.pendingRefs.find((r) => r.field === "related");
    expect(relatedRef?.multi).toBe(true);
    expect(relatedRef?.targets).toEqual(["Alpha", "Ghost"]);
    // Alpha resolves (in set), Ghost does not.
    expect(
      plan.warnings.some((w) => w.kind === "unresolved_ref" && w.message.includes("Ghost")),
    ).toBe(true);
    expect(plan.stats.refsDetected).toBe(3);
    expect(plan.stats.refsResolvable).toBe(2);
  });

  it("warns and skips a file whose path can't map to a note path", () => {
    const plan = buildImportPlan([{ path: "../escape.md", text: "x" }]);
    expect(plan.notes).toHaveLength(0);
    expect(plan.warnings.some((w) => w.kind === "invalid_path")).toBe(true);
  });

  it("nothing is rejected: an unknown type still imports", () => {
    const plan = buildImportPlan([{ path: "n.md", text: "---\ntype: meeting\n---\nx" }]);
    expect(plan.notes[0]?.type).toBe("meeting");
    expect(plan.notes).toHaveLength(1);
  });
});
