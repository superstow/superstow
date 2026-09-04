import { describe, expect, it, vi } from "vitest";
import { buildImportPlan } from "@/lib/notes/markdown-import";
import { applyImport, type ImportApplyDeps } from "@/lib/notes/markdown-import-apply";

// Build wikilink markup without a literal double-open-bracket in source.
const wl = (name: string) => `"[\u005b${name}]]"`;

function deps(over: Partial<ImportApplyDeps> = {}): {
  deps: ImportApplyDeps;
  created: Array<{ noteId: string; type: string; body: string }>;
  patched: Array<{ noteId: string; patch: { path: string; type: string; frontmatter: unknown } }>;
} {
  const created: Array<{ noteId: string; type: string; body: string }> = [];
  const patched: Array<{
    noteId: string;
    patch: { path: string; type: string; frontmatter: unknown };
  }> = [];
  let n = 0;
  const d: ImportApplyDeps = {
    createNote: async (input) => {
      created.push(input);
    },
    updateMetadata: async (noteId, patch) => {
      patched.push({ noteId, patch });
    },
    mintNoteId: () => `id-${++n}`,
    ...over,
  };
  return { deps: d, created, patched };
}

describe("applyImport", () => {
  it("creates each note and sets path/type/frontmatter", async () => {
    const plan = buildImportPlan([
      { path: "projects/Alpha.md", text: "---\ntype: project\nstatus: active\n---\nBody" },
    ]);
    const { deps: d, created, patched } = deps();
    const result = await applyImport(plan, d);
    expect(result.created).toBe(1);
    expect(result.failed).toBe(0);
    expect(created[0]).toMatchObject({ type: "project", body: "Body" });
    expect(patched[0]?.patch.path).toBe("projects/Alpha");
    expect(patched[0]?.patch.frontmatter).toMatchObject({ type: "project", status: "active" });
  });

  it("resolves frontmatter wikilink refs to created note ids", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      {
        path: "decide.md",
        text: `---\ntype: decision\nproject: ${wl("Alpha")}\nrelated:\n  - ${wl("Alpha")}\n---\n`,
      },
    ]);
    const { deps: d, patched } = deps();
    const result = await applyImport(plan, d);
    expect(result.created).toBe(2);
    const alphaId = patched.find((p) => p.patch.path === "Alpha")?.noteId;
    const decide = patched.find((p) => p.patch.path === "decide");
    expect((decide?.patch.frontmatter as Record<string, unknown>).project).toBe(alphaId);
    expect((decide?.patch.frontmatter as Record<string, unknown>).related).toEqual([alphaId]);
    expect(result.refsResolved).toBe(2);
  });

  it("leaves an unresolved ref field unset", async () => {
    const plan = buildImportPlan([
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Ghost")}\n---\n` },
    ]);
    const { deps: d, patched } = deps();
    const result = await applyImport(plan, d);
    expect((patched[0]?.patch.frontmatter as Record<string, unknown>).project).toBeUndefined();
    expect(result.refsResolved).toBe(0);
  });

  it("is best-effort: one failed note is counted and does not abort the rest", async () => {
    const plan = buildImportPlan([
      { path: "a.md", text: "---\ntype: capture\n---\nA" },
      { path: "b.md", text: "---\ntype: capture\n---\nB" },
    ]);
    const createNote = vi.fn(async (input: { noteId: string }) => {
      if (input.noteId === "id-1") throw new Error("boom");
    });
    const { deps: d } = deps({ createNote });
    const result = await applyImport(plan, d);
    expect(result.created).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.failures[0]?.path).toBe("a.md");
  });

  it("is idempotent via a manifest: an already-imported note is skipped", async () => {
    const plan = buildImportPlan([
      { path: "a.md", text: "---\ntype: capture\n---\nA" },
      { path: "b.md", text: "---\ntype: capture\n---\nB" },
    ]);
    const manifest = new Map<string, string>();
    manifest.set("a.md", "existing-id");
    const { deps: d, created } = deps({ manifest });
    const result = await applyImport(plan, d);
    expect(result.skipped).toBe(1);
    expect(result.created).toBe(1);
    expect(created.map((c) => c.body)).toEqual(["B"]);
  });

  it("imports notes under folders without minting any project notes or bindings", async () => {
    // Projects are deferred: import is a plain round-trip — folders stay derived
    // from note paths, no folder is auto-promoted to a project.
    const plan = buildImportPlan([
      { path: "docs/notes/a.md", text: "---\ntype: capture\n---\nA" },
      { path: "work/c.md", text: "---\ntype: capture\n---\nC" },
    ]);
    const { deps: d, created, patched } = deps();
    const result = await applyImport(plan, d);

    expect(result.created).toBe(2);
    // No synthetic project notes created; paths are preserved verbatim.
    expect(created.every((c) => c.type === "capture")).toBe(true);
    expect(patched.map((p) => p.patch.path).sort()).toEqual(["docs/notes/a", "work/c"]);
  });
});

/**
 * A real vault is around a thousand notes and the apply is serial, so it takes
 * about a minute. Without progress the interface says nothing for that minute,
 * and an import is the one operation where a user is already uneasy about what
 * is happening to their notes: silence reads as a hang.
 */
describe("progress reporting", () => {
  const threeFiles = [
    { path: "a.md", text: "one" },
    { path: "b.md", text: "two" },
    { path: "c.md", text: "three" },
  ];

  it("reports after every note, counting up to the total", async () => {
    const plan = buildImportPlan(threeFiles);
    const seen: Array<[number, number]> = [];
    const { deps: d } = deps({ onProgress: (done, total) => seen.push([done, total]) });

    await applyImport(plan, d);

    expect(seen).toEqual([
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });

  /**
   * Progress that stalls on the first failure is a worse lie than none: the bar
   * stops, the run continues, and the user concludes it hung at the very moment
   * something did go wrong.
   */
  it("keeps counting through a note that fails", async () => {
    const plan = buildImportPlan(threeFiles);
    const seen: number[] = [];
    let n = 0;
    const { deps: d } = deps({
      createNote: async () => {
        if (++n === 2) throw new Error("nope");
      },
      onProgress: (done) => seen.push(done),
    });

    const result = await applyImport(plan, d);

    expect(result.failed).toBe(1);
    expect(result.created).toBe(2);
    expect(seen).toEqual([1, 2, 3]);
  });

  /** A skipped note is progress too, or a re-import appears to stall. */
  it("counts notes skipped as already imported", async () => {
    const plan = buildImportPlan(threeFiles);
    const seen: number[] = [];
    const { deps: d } = deps({
      manifest: new Map([["a.md", "existing-1"]]),
      onProgress: (done) => seen.push(done),
    });

    const result = await applyImport(plan, d);

    expect(result.skipped).toBe(1);
    expect(seen).toEqual([1, 2, 3]);
  });

  /** Absent callback stays valid: every existing caller passes no such dep. */
  it("works without a progress callback", async () => {
    const plan = buildImportPlan(threeFiles);
    const { deps: d } = deps();
    await expect(applyImport(plan, d)).resolves.toMatchObject({ created: 3 });
  });
});
