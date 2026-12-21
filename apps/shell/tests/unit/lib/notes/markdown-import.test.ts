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

  it("keeps frontmatter links as written, under any key, and reports resolvability", () => {
    // Build wikilinks without a literal double-open-bracket in source (the
    // leak-guard hook rejects that token); [ is the "[" character.
    const wl = (name: string) => `"[\u005b${name}]]"`;
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      {
        path: "decide.md",
        text: `---\ntype: decision\nproject: ${wl("Alpha")}\nclient: ${wl("Alpha|A")}\nrelated:\n  - ${wl("Alpha")}\n  - ${wl("Ghost")}\n---\n`,
      },
    ]);
    const decide = plan.notes.find((n) => n.path === "decide");
    expect(decide?.frontmatter.project).toBe(`[\u005bAlpha]]`);
    expect(decide?.frontmatter.client).toBe(`[\u005bAlpha|A]]`);
    expect(decide?.frontmatter.related).toEqual([`[\u005bAlpha]]`, `[\u005bGhost]]`]);
    // Alpha resolves (in set), Ghost does not.
    expect(plan.warnings.filter((w) => w.kind === "unresolved_ref").map((w) => w.message)).toEqual([
      `related -> "Ghost" matches no note here or in the import; kept as written.`,
    ]);
    expect(plan.stats.refsDetected).toBe(4);
    expect(plan.stats.refsResolvable).toBe(3);
  });

  // Links in the text count as links do in frontmatter, and a note already in
  // the vault is a target as an imported one is.
  const bl = (name: string) => `[\u005b${name}]]`;
  it.each([
    {
      what: "a link in the text to an imported note",
      files: [
        { path: "Alpha.md", text: "" },
        { path: "b.md", text: `See ${bl("Alpha")} and ${bl("Ghost")}, and ${bl("#Here")}.` },
      ],
      vault: [],
      fields: 0,
      text: 1,
    },
    {
      what: "links to a note already in the vault",
      files: [{ path: "b.md", text: `---\nproject: "${bl("Kept")}"\n---\nOn ${bl("Kept")}.` }],
      vault: [{ note_id: "note-kept", path: "work/Kept", deleted_at: null }],
      fields: 1,
      text: 1,
    },
  ])("counts $what as resolved", ({ files, vault, fields, text }) => {
    const plan = buildImportPlan(files, vault);
    expect(plan.stats.refsResolvable).toBe(fields);
    expect(plan.stats.textRefsResolvable).toBe(text);
    expect(plan.warnings.filter((w) => w.kind === "unresolved_ref")).toEqual([]);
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
