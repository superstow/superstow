import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import type { Frontmatter } from "@/lib/api/types";
import { type ExportNote, exportNotes } from "@/lib/notes/markdown-export";
import { buildImportPlan, type ImportFile, splitFrontmatter } from "@/lib/notes/markdown-import";
import { applyImport } from "@/lib/notes/markdown-import-apply";
import { checkMeta } from "@/lib/notes/sealed-meta";

// Build wikilink markup without a literal double-open-bracket in source.
const wl = (name: string) => `"[\u005b${name}]]"`;

/**
 * Run a set of files through the full pipeline (import plan -> apply -> export)
 * and return the exported files. Captures the stored note shape from the apply
 * step's spies, exactly as the real app would persist it.
 */
async function roundTrip(
  files: ReadonlyArray<ImportFile>,
  onFailures: (failures: ReadonlyArray<unknown>) => void = (f) => expect(f).toEqual([]),
): Promise<Array<{ path: string; text: string }>> {
  const plan = buildImportPlan(files);
  // The store mints the ids, as a real one does, and refuses what the real
  // upload refuses: the same check runs before every seal.
  const stored = new Map<string, { body: string; path: string; frontmatter: Frontmatter }>();
  let n = 0;
  const result = await applyImport(plan, {
    createNote: async (input) => {
      checkMeta({ ...input, structure: null, imported: true });
      const noteId = `id-${++n}`;
      stored.set(noteId, { ...input });
      return noteId;
    },
    updateMetadata: async (noteId, patch) => {
      const existing = stored.get(noteId);
      if (!existing) throw new Error(`no such note: ${noteId}`);
      checkMeta({ ...existing, frontmatter: patch.frontmatter, structure: null });
      stored.set(noteId, { ...existing, frontmatter: patch.frontmatter });
    },
  });
  onFailures(result.failures);

  const notes: ExportNote[] = [...stored].map(([id, s]) => ({
    id,
    path: s.path,
    frontmatter: s.frontmatter,
    body: s.body,
  }));
  return [...exportNotes(notes).files];
}

const CORPUS: ImportFile[] = [
  { path: "Alpha.md", text: "---\ntype: project\nstatus: active\n---\nThe alpha project.\n" },
  {
    path: "decisions/Pick a db.md",
    text: `---\ntype: decision\nstatus: accepted\nproject: ${wl("Alpha")}\nrelated:\n  - ${wl("Alpha")}\n---\nWe picked SQLite.\n`,
  },
  {
    path: "inbox/A loose thought.md",
    text: "---\ncreated-at: 2026-06-19\ntags:\n  - idea\n  - draft\n---\nNo type here, just a thought.\n",
  },
  {
    path: "ref/Nested meta.md",
    text: "---\ntype: reference\nsource: https://example.org\nplugin:\n  a: 1\n  b: [x, y]\n---\nBody with **bold** and a - [ ] task.\n",
  },
];

describe("markdown round-trip parity", () => {
  it("export is a fixed point (import -> export is stable on a second pass)", async () => {
    const out1 = await roundTrip(CORPUS);
    const out2 = await roundTrip(out1);
    expect(out2).toEqual(out1);
  });

  it("preserves the critical shape across the round-trip", async () => {
    const out = await roundTrip(CORPUS);
    const byPath = new Map(out.map((f) => [f.path, f.text]));

    // Untyped note: no synthetic `type:` leaks into the export.
    const thought = byPath.get("inbox/A loose thought.md") ?? "";
    expect(thought).not.toContain("type:");
    expect(thought).toContain("created-at: 2026-06-19"); // hyphenated key kept
    expect(thought).toContain("No type here"); // body verbatim

    // Decision: ref ids turned back into wikilinks pointing at Alpha.
    const decision = byPath.get("decisions/Pick a db.md") ?? "";
    expect(decision).toContain("Alpha"); // the ref resolves back to the target name
    expect(decision).toContain("project:");
    expect(decision).toContain("We picked SQLite.");

    // Nested value re-expanded from the passthrough; no internal key leaks.
    const nested = byPath.get("ref/Nested meta.md") ?? "";
    expect(nested).not.toContain("_import_raw");
    expect(nested).toContain("plugin:");
    expect(nested).toContain("a: 1");
  });

  it("keeps an unresolved ref as written through the round-trip", async () => {
    const out = await roundTrip([
      {
        path: "decide.md",
        text: `---\ntype: decision\nproject: ${wl("Ghost")}\n---\nBody\n`,
      },
    ]);
    const byPath = new Map(out.map((f) => [f.path, f.text]));
    const exported = byPath.get("decide.md") ?? "";
    // The raw wikilink survives export rather than being dropped.
    expect(exported).toContain(`[\u005bGhost]]`);
    // And a second pass over the export is a fixed point (nothing to re-resolve).
    const out2 = await roundTrip(out);
    const exported2 = new Map(out2.map((f) => [f.path, f.text])).get("decide.md") ?? "";
    expect(exported2).toBe(exported);
  });

  it("every corpus note survives the round-trip (nothing dropped)", async () => {
    const out = await roundTrip(CORPUS);
    expect(out.map((f) => f.path).sort()).toEqual(
      [
        "Alpha.md",
        "decisions/Pick a db.md",
        "inbox/A loose thought.md",
        "ref/Nested meta.md",
      ].sort(),
    );
  });
});

describe("frontmatter the upload refuses as a field", () => {
  const related = Array.from({ length: 33 }, (_, i) => `  - ${wl(`N${i}`)}`).join("\n");
  const tags = Array.from({ length: 40 }, (_, i) => `  - t${i}`).join("\n");
  const FRONTMATTER = [
    "type: capture",
    "título: hola",
    "date.created: 2026-01-01",
    "Cost (USD): 12.5",
    "2024: a year",
    `${"k".repeat(70)}: long key`,
    `tags:\n${tags}`,
    `related:\n${related}`,
    `desc: ${"d".repeat(70 * 1024)}`,
    "limit: .inf",
    `project: ${wl("Alpha")}`,
    "",
  ].join("\n");
  const FILES: ImportFile[] = [
    { path: "Alpha.md", text: "Alpha body\n" },
    { path: "vault/odd .md", text: `---\n${FRONTMATTER}---\nBody\n` },
  ];

  it("imports every note with no failure", async () => {
    const out = await roundTrip(FILES);
    expect(out.map((f) => f.path).sort()).toEqual(["Alpha.md", "vault/odd.md"]);
  });

  it("gives back the original frontmatter on export, values and all", async () => {
    const out = await roundTrip(FILES);
    const odd = new Map(out.map((f) => [f.path, f.text])).get("vault/odd.md") ?? "";
    const { frontmatter, body } = splitFrontmatter(odd);
    // The fields come first and the kept-aside keys after them, so this is
    // the same mapping, not the same text.
    expect(parseYaml(frontmatter ?? "")).toEqual(parseYaml(FRONTMATTER));
    expect(body).toBe("Body\n");
  });

  it("is a fixed point on a second pass", async () => {
    const out1 = await roundTrip(FILES);
    const out2 = await roundTrip(out1);
    expect(out2).toEqual(out1);
  });
});
