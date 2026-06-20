import { describe, expect, it, vi } from "vitest";
import { buildImportPlan } from "@/lib/notes/markdown-import";
import { applyImport, type ImportApplyDeps } from "@/lib/notes/markdown-import-apply";

// Build wikilink markup without a literal double-open-bracket in source.
const wl = (name: string) => `"[\u005b${name}]]"`;

function deps(over: Partial<ImportApplyDeps> = {}): {
  deps: ImportApplyDeps;
  created: Array<{ noteId: string; type: string; body: string }>;
  patched: Array<{ noteId: string; patch: { path: string; type: string; frontmatter: unknown } }>;
  bound: Array<{ folderPath: string; projectNoteId: string }>;
} {
  const created: Array<{ noteId: string; type: string; body: string }> = [];
  const patched: Array<{
    noteId: string;
    patch: { path: string; type: string; frontmatter: unknown };
  }> = [];
  const bound: Array<{ folderPath: string; projectNoteId: string }> = [];
  let n = 0;
  const d: ImportApplyDeps = {
    createNote: async (input) => {
      created.push(input);
    },
    updateMetadata: async (noteId, patch) => {
      patched.push({ noteId, patch });
    },
    mintNoteId: () => `id-${++n}`,
    createBinding: async (folderPath, projectNoteId) => {
      bound.push({ folderPath, projectNoteId });
    },
    ...over,
  };
  return { deps: d, created, patched, bound };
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
    // The two notes have no slash → no folders → no projects.
    expect(result.projectsCreated).toBe(0);
    expect(created.map((c) => c.body)).toEqual(["B"]);
  });

  it("promotes each top-level folder to a project note + binding", async () => {
    const plan = buildImportPlan([
      { path: "docs/notes/a.md", text: "---\ntype: capture\n---\nA" },
      { path: "docs/b.md", text: "---\ntype: capture\n---\nB" },
      { path: "work/c.md", text: "---\ntype: capture\n---\nC" },
      // A root file (no slash) is not a folder and is not promoted.
      { path: "README.md", text: "Readme" },
    ]);
    const { deps: d, created, patched, bound } = deps();
    const result = await applyImport(plan, d);

    expect(result.created).toBe(4);
    expect(result.projectsCreated).toBe(2);
    // Two project notes minted, each an active project at the folder's path.
    const projects = patched.filter(
      (p) => (p.patch.frontmatter as Record<string, unknown>).type === "project",
    );
    expect(projects.map((p) => p.patch.path).sort()).toEqual(["docs", "work"]);
    for (const p of projects) {
      expect(p.patch.frontmatter).toMatchObject({ type: "project", status: "active" });
    }
    // Each folder is bound to the project note minted for it.
    expect(bound.map((b) => b.folderPath).sort()).toEqual(["docs", "work"]);
    const docsBinding = bound.find((b) => b.folderPath === "docs");
    const docsProject = patched.find(
      (p) =>
        (p.patch.frontmatter as Record<string, unknown>).type === "project" &&
        p.patch.path === "docs",
    );
    expect(docsBinding?.projectNoteId).toBe(docsProject?.noteId);
    // Project notes are created in addition to the imported notes.
    expect(created.filter((c) => c.type === "project")).toHaveLength(2);
  });

  it("does not re-promote a folder already bound to a project", async () => {
    const plan = buildImportPlan([
      { path: "docs/a.md", text: "---\ntype: capture\n---\nA" },
      { path: "work/b.md", text: "---\ntype: capture\n---\nB" },
    ]);
    const { deps: d, bound } = deps({ existingProjectFolders: new Set(["docs"]) });
    const result = await applyImport(plan, d);
    // Only the unbound folder is promoted.
    expect(result.projectsCreated).toBe(1);
    expect(bound.map((b) => b.folderPath)).toEqual(["work"]);
  });
});
