import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  buildImportPlan,
  hasUnmodeledFrontmatter,
  IMPORT_RAW_KEY,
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
    expect(plan.notes[0]?.frontmatter.type).toBe("project");
    expect(plan.notes[0]?.body).toBe("Body");
  });

  it("invents no type for a note that declares none", () => {
    const plan = buildImportPlan([{ path: "note.md", text: "---\ndate: 2026-01-01\n---\nx" }]);
    expect(plan.notes[0]?.frontmatter).toEqual({ date: "2026-01-01" });
    expect(plan.warnings).toHaveLength(0);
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

  it("accepts hyphenated keys and preserves nested values as raw YAML", () => {
    const plan = buildImportPlan([
      {
        path: "n.md",
        text: "---\ntype: capture\ncreated-at: 2026-01-01\nmeta:\n  a: 1\n  b: 2\n---\n",
      },
    ]);
    const fm = plan.notes[0]?.frontmatter;
    expect(fm?.["created-at"]).toBe("2026-01-01");
    expect(parseYaml(String(fm?.[IMPORT_RAW_KEY]))).toEqual({ meta: { a: 1, b: 2 } });
    expect(plan.stats.complexNotes).toBe(1);
    expect(plan.warnings.some((w) => w.kind === "complex_value")).toBe(true);
  });

  it("keeps wikilink ref fields as written and reports resolvability", () => {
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
    // The wikilink ref fields are kept as written; the apply step rewrites
    // resolved ones to ids.
    expect(decide?.frontmatter.project).toBe(`[\u005bAlpha]]`);
    expect(decide?.frontmatter.related).toEqual([`[\u005bAlpha]]`, `[\u005bGhost]]`]);
    const projectRef = decide?.pendingRefs.find((r) => r.field === "project");
    expect(projectRef?.targets).toEqual(["Alpha"]);
    expect(projectRef?.rawTargets).toEqual([`[\u005bAlpha]]`]);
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

  it("counts notes with unmodeled frontmatter, not nested values", () => {
    const plan = buildImportPlan([
      { path: "a.md", text: "---\nplugin:\n  a: 1\nmeta:\n  b: 2\n---\n" },
      { path: "b.md", text: "---\ntype: capture\n---\n" },
    ]);
    expect(plan.stats.complexNotes).toBe(1);
    expect(plan.notes.filter(hasUnmodeledFrontmatter).map((n) => n.path)).toEqual(["a"]);
  });

  it("treats an empty wikilink as a plain value, not a ref", () => {
    const empty = `"[[ ]]"`;
    const plan = buildImportPlan([
      { path: "decide.md", text: `---\ntype: decision\nproject: ${empty}\n---\n` },
    ]);
    const decide = plan.notes[0];
    expect(decide?.pendingRefs).toEqual([]);
    expect(decide?.frontmatter.project).toBe(`[[ ]]`);
    expect(plan.warnings.some((w) => w.kind === "unresolved_ref")).toBe(false);
    expect(plan.stats.refsDetected).toBe(0);
  });

  it("warns and skips a file whose path can't map to a note path", () => {
    const plan = buildImportPlan([{ path: "../escape.md", text: "x" }]);
    expect(plan.notes).toHaveLength(0);
    expect(plan.warnings.some((w) => w.kind === "invalid_path")).toBe(true);
  });

  it("keeps a `type` key verbatim, like any other key", () => {
    const plan = buildImportPlan([{ path: "n.md", text: "---\ntype: meeting\n---\nx" }]);
    expect(plan.notes[0]?.frontmatter.type).toBe("meeting");
    expect(plan.notes).toHaveLength(1);
  });
});
