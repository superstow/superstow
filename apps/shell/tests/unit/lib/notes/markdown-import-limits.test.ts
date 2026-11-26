/**
 * The import preview holds only what the upload accepts. Every planned note
 * must pass the same checks the upload runs (`checkMeta`), and must fit the
 * engine's size limits, so nothing the preview called fine fails one by one at
 * the end. What cannot be a field is kept aside under the reserved raw key, not
 * dropped, and the export gives it back.
 */

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { noteToMarkdown } from "@/lib/notes/markdown-export";
import {
  buildImportPlan,
  IMPORT_RAW_KEY,
  type PlannedNote,
  splitFrontmatter,
} from "@/lib/notes/markdown-import";
import { checkMeta } from "@/lib/notes/sealed-meta";

// Wikilink markup without a literal double-open-bracket in source.
const wl = (name: string) => `"[\u005b${name}]]"`;

/** The note as the upload would seal it; throws what the upload would. */
function upload(note: PlannedNote) {
  checkMeta({ path: note.path, frontmatter: note.frontmatter, structure: null, imported: true });
}

/** The frontmatter an export writes for a planned note, parsed. */
function exported(note: PlannedNote): Record<string, unknown> {
  const text = noteToMarkdown(
    { id: "n1", path: note.path, frontmatter: note.frontmatter, body: note.body },
    new Map(),
  );
  const { frontmatter } = splitFrontmatter(text);
  return (frontmatter === null ? {} : parseYaml(frontmatter)) as Record<string, unknown>;
}

function planOne(fm: string, path = "n.md", body = "Body\n") {
  const plan = buildImportPlan([{ path, text: `---\n${fm}---\n${body}` }]);
  return { plan, note: plan.notes[0] as PlannedNote };
}

const LONG_KEY = "k".repeat(65);
const BAD_KEYS_YAML = [
  "type: capture",
  "título: hola",
  "date.created: 2026-01-01",
  "Cost (USD): 12",
  "2024: a year",
  `${LONG_KEY}: long key`,
  "",
].join("\n");

describe("frontmatter the upload refuses as a field", () => {
  it("keeps every unusable key aside, and the note uploads", () => {
    const { plan, note } = planOne(BAD_KEYS_YAML);
    expect(plan.notes).toHaveLength(1);
    expect(note.frontmatter.type).toBe("capture");
    for (const key of ["título", "date.created", "Cost (USD)", "2024", LONG_KEY]) {
      expect(note.frontmatter[key]).toBeUndefined();
      expect(note.keptAside.map((k) => k.key)).toContain(key);
    }
    expect(note.frontmatter[IMPORT_RAW_KEY]).toBeDefined();
    expect(() => upload(note)).not.toThrow();
  });

  it("gives the kept keys back on export, values and all", () => {
    const { note } = planOne(BAD_KEYS_YAML);
    expect(exported(note)).toEqual(parseYaml(BAD_KEYS_YAML));
  });

  it("keeps a list over 32 items aside, tags or links alike", () => {
    const tags = Array.from({ length: 33 }, (_, i) => `  - t${i}`).join("\n");
    const related = Array.from({ length: 33 }, (_, i) => `  - ${wl(`N${i}`)}`).join("\n");
    const fm = `tags:\n${tags}\nrelated:\n${related}\n`;
    const { note } = planOne(fm);
    expect(note.frontmatter.tags).toBeUndefined();
    expect(note.frontmatter.related).toBeUndefined();
    expect(note.keptAside.map((k) => k.key).sort()).toEqual(["related", "tags"]);
    // A kept-aside link list is not linked: it is stored as written.
    expect(note.pendingRefs).toEqual([]);
    expect(() => upload(note)).not.toThrow();
    expect(exported(note)).toEqual(parseYaml(fm));
  });

  it("keeps a value over 64 KB aside, and it still uploads", () => {
    const big = "x".repeat(100 * 1024);
    const fm = `type: capture\ndesc: ${big}\n`;
    const { plan, note } = planOne(fm);
    expect(plan.notes).toHaveLength(1);
    expect(note.frontmatter.desc).toBeUndefined();
    expect(note.keptAside.map((k) => k.key)).toEqual(["desc"]);
    expect(() => upload(note)).not.toThrow();
    expect(exported(note)).toEqual(parseYaml(fm));
  });

  it("keeps .inf aside and gives it back as .inf, not null", () => {
    const fm = "limit: .inf\nfloor: -.inf\nodd: .nan\n";
    const { note } = planOne(fm);
    expect(note.keptAside.map((k) => k.key).sort()).toEqual(["floor", "limit", "odd"]);
    expect(() => upload(note)).not.toThrow();
    const back = exported(note);
    expect(back.limit).toBe(Number.POSITIVE_INFINITY);
    expect(back.floor).toBe(Number.NEGATIVE_INFINITY);
    expect(back.odd).toBeNaN();
  });

  it("says why each key was kept aside", () => {
    const { note } = planOne(`título: x\ntags:\n${"  - a\n".repeat(33)}`);
    const reasons = new Map(note.keptAside.map((k) => [k.key, k.reason]));
    expect(reasons.get("título")).toMatch(/usable/);
    expect(reasons.get("tags")).toMatch(/32 items/);
  });

  it("keeps aside a key named like the reserved raw key, and gives it back", () => {
    const fm = `${IMPORT_RAW_KEY}: mine\nplugin:\n  a: 1\n`;
    const { note } = planOne(fm);
    expect(() => upload(note)).not.toThrow();
    expect(exported(note)).toEqual(parseYaml(fm));
  });

  it("keeps nested values aside together with refused ones, in one place", () => {
    const fm = "plugin:\n  a: 1\nCost (USD): 3\n";
    const { plan, note } = planOne(fm);
    expect(plan.stats.complexNotes).toBe(1);
    expect(note.keptAside.map((k) => k.key).sort()).toEqual(["Cost (USD)", "plugin"]);
    expect(exported(note)).toEqual(parseYaml(fm));
  });
});

describe("paths the upload refuses", () => {
  it("trims a space before the extension", () => {
    const plan = buildImportPlan([{ path: "vault/name .md", text: "x" }]);
    expect(plan.notes.map((n) => n.path)).toEqual(["vault/name"]);
    expect(() => upload(plan.notes[0] as PlannedNote)).not.toThrow();
    expect(plan.warnings.some((w) => w.kind === "trimmed_path")).toBe(true);
  });

  it("trims every folder segment too", () => {
    const plan = buildImportPlan([{ path: " vault/Projects /plan .md", text: "x" }]);
    expect(plan.notes.map((n) => n.path)).toEqual(["vault/Projects/plan"]);
  });

  it("gives a trimmed note a free name when another note has it", () => {
    const plan = buildImportPlan([
      { path: "vault/name .md", text: "trimmed" },
      { path: "vault/name.md", text: "as is" },
    ]);
    const byBody = new Map(plan.notes.map((n) => [n.body, n.path]));
    expect(byBody.get("as is")).toBe("vault/name");
    expect(byBody.get("trimmed")).toBe("vault/name 2");
  });

  it("skips a path the upload refuses, with the reason", () => {
    const plan = buildImportPlan([{ path: "vault/a\u007fb.md", text: "x" }]);
    expect(plan.notes).toHaveLength(0);
    const warning = plan.warnings.find((w) => w.kind === "invalid_path");
    expect(warning?.message).toMatch(/control characters/);
  });
});

describe("notes too large for the engine", () => {
  it("flags a body too large to store, with its size, and plans no upload", () => {
    const body = "a".repeat(7 * 1024 * 1024);
    const plan = buildImportPlan([
      { path: "big.md", text: body },
      { path: "small.md", text: "ok" },
    ]);
    expect(plan.notes.map((n) => n.path)).toEqual(["small"]);
    const warning = plan.warnings.find((w) => w.kind === "too_large");
    expect(warning?.path).toBe("big.md");
    expect(warning?.message).toMatch(/7\.0 MB/);
    expect(plan.stats.notImported).toBe(1);
  });

  it("takes a body just under the limit", () => {
    const body = "a".repeat(6 * 1024 * 1024 - 1024);
    const plan = buildImportPlan([{ path: "big.md", text: body }]);
    expect(plan.notes).toHaveLength(1);
  });

  it("flags frontmatter too large to store, with its size", () => {
    const value = "y".repeat(70 * 1024);
    const fm = Array.from({ length: 8 }, (_, i) => `v${i}: ${value}`).join("\n");
    const plan = buildImportPlan([{ path: "heavy.md", text: `---\n${fm}\n---\nbody` }]);
    expect(plan.notes).toHaveLength(0);
    const warning = plan.warnings.find((w) => w.kind === "too_large");
    expect(warning?.message).toMatch(/KB/);
  });

  it("does not count a link to a note it will not import as resolvable", () => {
    const plan = buildImportPlan([
      { path: "big.md", text: "a".repeat(7 * 1024 * 1024) },
      { path: "d.md", text: `---\nproject: ${wl("big")}\n---\n` },
    ]);
    expect(plan.stats.refsResolvable).toBe(0);
    expect(plan.warnings.some((w) => w.kind === "unresolved_ref")).toBe(true);
  });
});

describe("export of notes imported before", () => {
  it("still reads a raw value stored as JSON", () => {
    const text = noteToMarkdown(
      {
        id: "n1",
        path: "n",
        frontmatter: { type: "x", [IMPORT_RAW_KEY]: JSON.stringify({ meta: { a: 1 } }) },
        body: "b",
      },
      new Map(),
    );
    const { frontmatter } = splitFrontmatter(text);
    expect(parseYaml(frontmatter ?? "")).toEqual({ type: "x", meta: { a: 1 } });
  });
});
