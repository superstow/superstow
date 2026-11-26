import { describe, expect, it, vi } from "vitest";
import { NetworkError, RequestTimeoutError } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Frontmatter } from "@/lib/api/types";
import { buildImportPlan } from "@/lib/notes/markdown-import";
import {
  applyImport,
  type ImportApplyDeps,
  type ImportProgress,
} from "@/lib/notes/markdown-import-apply";

// Build wikilink markup without a literal double-open-bracket in source.
const wl = (name: string) => `"[\u005b${name}]]"`;

type StoredNote = { body: string; path: string; frontmatter: Frontmatter };

/**
 * A stand-in for a real store, and deliberately strict about the two things a
 * real one is strict about: it mints its own note ids, and it refuses a patch
 * addressed to an id it never issued.
 *
 * The double this replaced did neither. It adopted whatever id the caller
 * offered, so an import that made up ids and patched them looked correct here
 * while, against a real store -- which mints its own -- every patch
 * addressed a note that did not exist, and a whole vault imported unfiled and
 * named after raw ids. A double that accepts what no real store accepts cannot
 * fail, and a test that cannot fail is not a test.
 */
function fakeStore(over: Partial<ImportApplyDeps> = {}): {
  deps: ImportApplyDeps;
  notes: Map<string, StoredNote>;
  patched: Array<{ noteId: string; patch: { frontmatter: Frontmatter } }>;
} {
  const notes = new Map<string, StoredNote>();
  const patched: Array<{ noteId: string; patch: { frontmatter: Frontmatter } }> = [];
  let n = 0;
  const d: ImportApplyDeps = {
    createNote: async (input) => {
      const noteId = `store-${++n}`; // the store's id, not the caller's
      notes.set(noteId, { ...input });
      return noteId;
    },
    updateMetadata: async (noteId, patch) => {
      const existing = notes.get(noteId);
      if (!existing) throw new Error(`no such note: ${noteId}`);
      notes.set(noteId, { ...existing, frontmatter: patch.frontmatter });
      patched.push({ noteId, patch });
    },
    ...over,
  };
  return { deps: d, notes, patched };
}

const byPath = (notes: Map<string, StoredNote>, path: string) =>
  [...notes.entries()].find(([, v]) => v.path === path);

describe("applyImport", () => {
  it("files each note at its path, with its frontmatter verbatim", async () => {
    const plan = buildImportPlan([
      { path: "projects/Alpha.md", text: "---\ntype: project\nstatus: active\n---\nBody" },
    ]);
    const { deps: d, notes } = fakeStore();
    const result = await applyImport(plan, d);
    expect(result.created).toBe(1);
    expect(result.failed).toBe(0);
    expect([...notes.values()][0]).toMatchObject({
      body: "Body",
      path: "projects/Alpha",
    });
    expect([...notes.values()][0]?.frontmatter).toMatchObject({
      type: "project",
      status: "active",
    });
  });

  /**
   * The regression this file exists for. A note has to be filed by the id the
   * store issued; an id the caller invented addresses nothing.
   */
  it("addresses notes by the id the store assigned, never one of its own", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
    ]);
    const { deps: d, notes, patched } = fakeStore();

    const result = await applyImport(plan, d);

    // No patch was refused, so every id used was one the store had issued.
    expect(result.failures).toEqual([]);
    expect(patched.every((p) => notes.has(p.noteId))).toBe(true);
    expect(result.created).toBe(2);
  });

  it("sets a note's path as it is created, not in a later patch", async () => {
    // A patch that never runs must not be what decides where a note lives, so
    // the path has to be on the create call itself.
    const plan = buildImportPlan([{ path: "docs/deep/a.md", text: "---\ntype: capture\n---\nA" }]);
    const created: Array<{ path: string }> = [];
    const { deps: d } = fakeStore({
      createNote: async (input) => {
        created.push({ path: input.path });
        return "store-1";
      },
    });

    await applyImport(plan, d);

    expect(created).toEqual([{ path: "docs/deep/a" }]);
  });

  it("resolves frontmatter wikilink refs to the stored note ids", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      {
        path: "decide.md",
        text: `---\ntype: decision\nproject: ${wl("Alpha")}\nrelated:\n  - ${wl("Alpha")}\n---\n`,
      },
    ]);
    const { deps: d, notes } = fakeStore();
    const result = await applyImport(plan, d);

    const alphaId = byPath(notes, "Alpha")?.[0];
    const decide = byPath(notes, "decide")?.[1];
    expect(alphaId).toBeDefined();
    expect(decide?.frontmatter.project).toBe(alphaId);
    expect(decide?.frontmatter.related).toEqual([alphaId]);
    expect(result.refsResolved).toBe(2);
  });

  it("resolves the resolvable part of a mixed multi ref, keeping the rest as written", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      {
        path: "decide.md",
        text: `---\ntype: decision\nrelated:\n  - ${wl("Alpha")}\n  - ${wl("Ghost")}\n---\n`,
      },
    ]);
    const { deps: d, notes } = fakeStore();
    const result = await applyImport(plan, d);

    const alphaId = byPath(notes, "Alpha")?.[0];
    const decide = byPath(notes, "decide")?.[1];
    expect(decide?.frontmatter.related).toEqual([alphaId, `[\u005bGhost]]`]);
    expect(result.refsResolved).toBe(1);
    expect(result.unresolvedRefs).toEqual([
      { path: "decide.md", field: "related", targets: ["Ghost"] },
    ]);
  });

  it("keeps an unresolved ref field as written", async () => {
    const plan = buildImportPlan([
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Ghost")}\n---\n` },
    ]);
    const { deps: d, notes } = fakeStore();
    const result = await applyImport(plan, d);
    expect([...notes.values()][0]?.frontmatter.project).toBe(`[\u005bGhost]]`);
    expect(result.refsResolved).toBe(0);
  });

  /**
   * Alpha was in the import, so the preview counted the link as resolvable.
   * It was not set because Alpha's create failed, which the failures list
   * names; it is not a link to nothing.
   */
  it("reports a ref whose target note failed to create as not set", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
    ]);
    const { deps: d } = fakeStore({
      createNote: async (input) => {
        if (input.path === "Alpha") throw new Error("store refused");
        return "store-ok";
      },
    });
    const result = await applyImport(plan, d);

    expect(result.failed).toBe(1);
    expect(result.failures).toEqual([{ path: "Alpha.md", message: "store refused" }]);
    expect(result.unsetRefs).toEqual([
      { path: "decide.md", field: "project", targets: ["Alpha"], reason: "failed" },
    ]);
    expect(result.unresolvedRefs).toEqual([]);
  });

  it("counts notes carrying unmodeled frontmatter, post-run", async () => {
    const plan = buildImportPlan([
      { path: "a.md", text: "---\nplugin:\n  a: 1\n---\nBody" },
      { path: "b.md", text: "---\ntype: capture\n---\nBody" },
    ]);
    const { deps: d } = fakeStore();
    const result = await applyImport(plan, d);
    expect(result.notesWithRaw).toBe(1);
  });

  it("reports no unresolved refs when every target resolves", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
    ]);
    const { deps: d } = fakeStore();
    const result = await applyImport(plan, d);
    expect(result.unresolvedRefs).toEqual([]);
    expect(result.notesWithRaw).toBe(0);
  });

  /**
   * A link pass that did not run for a note leaves its wikilinks as written,
   * resolvable or not. The result has to say those links were not set, not
   * that nothing failed to resolve.
   */
  it("reports links on a note the run stopped before linking as not set", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      {
        path: "decide.md",
        text: `---\ntype: decision\nproject: ${wl("Alpha")}\nrelated:\n  - ${wl("Alpha")}\n  - ${wl("Ghost")}\n---\n`,
      },
    ]);
    const controller = new AbortController();
    const { deps: d, notes } = fakeStore();
    const result = await applyImport(plan, {
      ...d,
      signal: controller.signal,
      // Both notes written: stop before the link pass starts.
      onProgress: ({ done }) => {
        if (done === 2) controller.abort();
      },
    });

    expect(result.stopped).toBe(true);
    expect(result.refsResolved).toBe(0);
    expect(byPath(notes, "decide")?.[1]?.frontmatter.project).toBe(`[[Alpha]]`);
    expect(result.unsetRefs).toEqual([
      { path: "decide.md", field: "project", targets: ["Alpha"], reason: "stopped" },
      { path: "decide.md", field: "related", targets: ["Alpha"], reason: "stopped" },
    ]);
    // Ghost names no note in the import, so it would not have resolved anyway.
    expect(result.unresolvedRefs).toEqual([
      { path: "decide.md", field: "related", targets: ["Ghost"] },
    ]);
  });

  it("counts a link to a note the stop kept from being written as not set", async () => {
    const plan = buildImportPlan([
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
    ]);
    const controller = new AbortController();
    const { deps: d } = fakeStore();
    const result = await applyImport(plan, {
      ...d,
      signal: controller.signal,
      onProgress: ({ done }) => {
        if (done === 1) controller.abort();
      },
    });

    expect(result.created).toBe(1);
    expect(result.unsetRefs).toEqual([
      { path: "decide.md", field: "project", targets: ["Alpha"], reason: "stopped" },
    ]);
    expect(result.unresolvedRefs).toEqual([]);
  });

  it("reports links on a note whose link pass failed as not set", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "one.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
      { path: "two.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
    ]);
    const { deps: d, notes } = fakeStore();
    const oneId = () => byPath(notes, "one")?.[0];
    const result = await applyImport(plan, {
      ...d,
      updateMetadata: async (noteId, patch) => {
        if (noteId === oneId()) throw new Error("offline");
        await d.updateMetadata(noteId, patch);
      },
    });

    expect(result.refsResolved).toBe(1);
    expect(byPath(notes, "one")?.[1]?.frontmatter.project).toBe(`[[Alpha]]`);
    expect(result.unsetRefs).toEqual([
      { path: "one.md", field: "project", targets: ["Alpha"], reason: "failed" },
    ]);
    expect(result.unresolvedRefs).toEqual([]);
  });

  it("reports nothing not set when the run links every note", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
    ]);
    const result = await applyImport(plan, fakeStore().deps);
    expect(result.unsetRefs).toEqual([]);
  });

  /** A note this run did not create is not this run's to report on. */
  it("leaves notes the manifest skipped out of the post-run report", async () => {
    const plan = buildImportPlan([
      {
        path: "decide.md",
        text: `---\ntype: decision\nproject: ${wl("Ghost")}\nplugin:\n  a: 1\n---\n`,
      },
    ]);
    const manifest = new Map<string, string>([["decide.md", "existing-id"]]);
    const result = await applyImport(plan, fakeStore({ manifest }).deps);

    expect(result.created).toBe(0);
    expect(result.skipped).toBe(1);
    expect(result.unresolvedRefs).toEqual([]);
    expect(result.unsetRefs).toEqual([]);
    expect(result.notesWithRaw).toBe(0);
  });

  it("counts a note with two nested values once", async () => {
    const plan = buildImportPlan([
      { path: "a.md", text: "---\nplugin:\n  a: 1\nmeta:\n  b: 2\n---\nBody" },
    ]);
    const result = await applyImport(plan, fakeStore().deps);
    expect(result.notesWithRaw).toBe(1);
  });

  /** A note with no refs costs one call, not two. */
  it("does not patch a note that carries no refs", async () => {
    const plan = buildImportPlan([{ path: "a.md", text: "---\ntype: capture\n---\nA" }]);
    const { deps: d, patched } = fakeStore();
    await applyImport(plan, d);
    expect(patched).toEqual([]);
  });

  it("is best-effort: one failed note is counted and does not abort the rest", async () => {
    const plan = buildImportPlan([
      { path: "a.md", text: "---\ntype: capture\n---\nA" },
      { path: "b.md", text: "---\ntype: capture\n---\nB" },
    ]);
    let n = 0;
    const createNote = vi.fn(async () => {
      if (++n === 1) throw new Error("boom");
      return `store-${n}`;
    });
    const { deps: d } = fakeStore({ createNote });
    const result = await applyImport(plan, d);
    expect(result.created).toBe(1);
    expect(result.failed).toBe(1);
    expect(result.failures[0]?.path).toBe("a.md");
  });

  /**
   * A body that is in but whose links are not is worth reporting, and is not
   * a failure to import: the note is there, filed, readable.
   */
  it("reports a note that was written but whose links could not be set", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
    ]);
    const { deps: d } = fakeStore({
      updateMetadata: async () => {
        throw new Error("offline");
      },
    });

    const result = await applyImport(plan, d);

    expect(result.created).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.failures[0]).toMatchObject({ path: "decide.md" });
    expect(result.failures[0]?.message).toContain("links not set");
  });

  it("is idempotent via a manifest: an already-imported note is skipped", async () => {
    const plan = buildImportPlan([
      { path: "a.md", text: "---\ntype: capture\n---\nA" },
      { path: "b.md", text: "---\ntype: capture\n---\nB" },
    ]);
    const manifest = new Map<string, string>([["a.md", "existing-id"]]);
    const { deps: d, notes } = fakeStore({ manifest });
    const result = await applyImport(plan, d);
    expect(result.skipped).toBe(1);
    expect(result.created).toBe(1);
    expect([...notes.values()].map((v) => v.body)).toEqual(["B"]);
  });

  /** A ref into the already-imported half of a vault still has to land. */
  it("resolves a ref pointing at a note the manifest skipped", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
    ]);
    const manifest = new Map<string, string>([["Alpha.md", "existing-id"]]);
    const { deps: d, notes } = fakeStore({ manifest });

    const result = await applyImport(plan, d);

    expect(result.refsResolved).toBe(1);
    expect(byPath(notes, "decide")?.[1]?.frontmatter.project).toBe("existing-id");
  });

  it("imports notes under folders without minting any project notes or bindings", async () => {
    // Projects are deferred: import is a plain round-trip — folders stay derived
    // from note paths, no folder is auto-promoted to a project.
    const plan = buildImportPlan([
      { path: "docs/notes/a.md", text: "---\ntype: capture\n---\nA" },
      { path: "work/c.md", text: "---\ntype: capture\n---\nC" },
    ]);
    const { deps: d, notes } = fakeStore();
    const result = await applyImport(plan, d);

    expect(result.created).toBe(2);
    // No synthetic project notes created; paths are preserved verbatim.
    expect([...notes.values()].every((c) => c.frontmatter.type === "capture")).toBe(true);
    expect([...notes.values()].map((v) => v.path).sort()).toEqual(["docs/notes/a", "work/c"]);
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

  it("reports after every note, counting up to the total and naming the file", async () => {
    const plan = buildImportPlan(threeFiles);
    const seen: ImportProgress[] = [];
    const { deps: d } = fakeStore({ onProgress: (p) => seen.push(p) });

    await applyImport(plan, d);

    expect(seen).toEqual([
      { done: 1, total: 3, phase: "writing", path: "a.md" },
      { done: 2, total: 3, phase: "writing", path: "b.md" },
      { done: 3, total: 3, phase: "writing", path: "c.md" },
    ]);
  });

  /**
   * The linking pass is counted in the total from the start. A bar that fills
   * and then keeps working is the same hang it exists to rule out.
   */
  it("counts the ref-linking pass in the total", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
    ]);
    const seen: ImportProgress[] = [];
    const { deps: d } = fakeStore({ onProgress: (p) => seen.push(p) });

    await applyImport(plan, d);

    expect(seen).toEqual([
      { done: 1, total: 3, phase: "writing", path: "Alpha.md" },
      { done: 2, total: 3, phase: "writing", path: "decide.md" },
      { done: 3, total: 3, phase: "linking", path: "decide.md" },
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
    const { deps: d } = fakeStore({
      createNote: async () => {
        if (++n === 2) throw new Error("nope");
        return `store-${n}`;
      },
      onProgress: (p) => seen.push(p.done),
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
    const { deps: d } = fakeStore({
      manifest: new Map([["a.md", "existing-1"]]),
      onProgress: (p) => seen.push(p.done),
    });

    const result = await applyImport(plan, d);

    expect(result.skipped).toBe(1);
    expect(seen).toEqual([1, 2, 3]);
  });

  /** Absent callback stays valid: every existing caller passes no such dep. */
  it("works without a progress callback", async () => {
    const plan = buildImportPlan(threeFiles);
    const { deps: d } = fakeStore();
    await expect(applyImport(plan, d)).resolves.toMatchObject({ created: 3 });
  });

  it("stops between notes when its signal aborts, and keeps what it wrote", async () => {
    const plan = buildImportPlan(
      Array.from({ length: 5 }, (_, i) => ({ path: `n${i}.md`, text: `Body ${i}` })),
    );
    const controller = new AbortController();
    const { deps: d, notes } = fakeStore();
    const result = await applyImport(plan, {
      ...d,
      signal: controller.signal,
      onProgress: ({ done }) => {
        if (done === 2) controller.abort();
      },
    });
    expect(result.stopped).toBe(true);
    expect(result.created).toBe(2);
    expect(notes.size).toBe(2);
  });

  it("is not stopped when it runs to the end", async () => {
    const plan = buildImportPlan([{ path: "a.md", text: "A" }]);
    const result = await applyImport(plan, fakeStore().deps);
    expect(result.stopped).toBe(false);
  });
});

/**
 * A long import has to outlast a network drop. With the network off for 15 s
 * at note 290 of 2000, every note after it failed in a few milliseconds each
 * and the run said "complete" before the network came back. A network error
 * now pauses the run and tries the same note again; only a real refusal of
 * one note is that note's failure.
 */
describe("applyImport over a network that drops", () => {
  /** What the API client throws when fetch gets no answer. */
  const offline = () => new NetworkError("/notes", new TypeError("Failed to fetch"));

  const files = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ path: `n${i}.md`, text: `Body ${i}` }));

  /**
   * A store behind a network that fails `drops` creates from the `from`th
   * call on, and then comes back. Like the web transport it mints the id
   * into the attempt on the first try and, when a later try of the same
   * attempt finds that id taken, answers with the note the earlier try made.
   * With `lands`, a dropped create reached the server and only its answer
   * was lost: the case where a careless retry makes a second note.
   */
  function flakyStore(opts: {
    drops: number;
    from?: number;
    error?: () => unknown;
    lands?: boolean;
  }) {
    const notes = new Map<string, StoredNote>();
    let minted = 0;
    let calls = 0;
    let left = opts.drops;
    const createNote: ImportApplyDeps["createNote"] = async ({ attempt, ...input }) => {
      calls++;
      attempt.noteId ??= `store-${++minted}`;
      const id = attempt.noteId;
      if (calls >= (opts.from ?? 1) && left > 0) {
        left--;
        if (opts.lands ?? true) notes.set(id, input);
        throw opts.error ? opts.error() : offline();
      }
      if (notes.has(id)) return id;
      notes.set(id, input);
      return id;
    };
    return { createNote, notes, calls: () => calls };
  }

  function recorder() {
    const waits: number[] = [];
    const waiting: boolean[] = [];
    return {
      waits,
      waiting,
      wait: async (ms: number) => {
        waits.push(ms);
      },
      onWaiting: (w: boolean) => {
        waiting.push(w);
      },
    };
  }

  it("waits out a drop and imports every note once, none failed, none twice", async () => {
    const plan = buildImportPlan(files(5));
    const store = flakyStore({ drops: 4, from: 3 });
    const { deps } = fakeStore({ createNote: store.createNote });
    const r = recorder();
    const result = await applyImport(plan, { ...deps, wait: r.wait, onWaiting: r.onWaiting });

    expect(result.failed).toBe(0);
    expect(result.failures).toEqual([]);
    expect(result.created).toBe(5);
    expect(store.notes.size).toBe(5);
    expect(r.waits).toEqual([1000, 2000, 4000, 8000]);
    // It says it is waiting, and says when it is no longer.
    expect(r.waiting).toEqual([true, false]);
  });

  it("keeps trying every 15 s once the backoff tops out", async () => {
    const plan = buildImportPlan(files(1));
    const store = flakyStore({ drops: 8, lands: false });
    const { deps } = fakeStore({ createNote: store.createNote });
    const r = recorder();
    const result = await applyImport(plan, { ...deps, wait: r.wait });
    expect(result.created).toBe(1);
    expect(r.waits).toEqual([1, 2, 4, 8, 15, 15, 15, 15].map((s) => s * 1000));
  });

  it.each([
    ["a gateway's 502", () => new ApiErrorResponse(502, { code: "server_error", message: "x" })],
    ["a 503", () => new ApiErrorResponse(503, { code: "server_error", message: "x" })],
    ["a 504", () => new ApiErrorResponse(504, { code: "server_error", message: "x" })],
    ["a 408", () => new ApiErrorResponse(408, { code: "server_error", message: "x" })],
    ["a request that timed out", () => new RequestTimeoutError("/notes")],
  ])("tries again after %s", async (_label, error) => {
    const plan = buildImportPlan(files(3));
    const store = flakyStore({ drops: 2, from: 2, error });
    const { deps } = fakeStore({ createNote: store.createNote });
    const r = recorder();
    const result = await applyImport(plan, { ...deps, wait: r.wait });
    expect(result.failed).toBe(0);
    expect(store.notes.size).toBe(3);
    expect(r.waits).toHaveLength(2);
  });

  it("does not wait out a bare TypeError: that is a bug, not the network", async () => {
    const plan = buildImportPlan(files(2));
    const store = flakyStore({
      drops: 1,
      lands: false,
      error: () => new TypeError("x is undefined"),
    });
    const { deps } = fakeStore({ createNote: store.createNote });
    const r = recorder();
    const result = await applyImport(plan, { ...deps, wait: r.wait });
    expect(result.failed).toBe(1);
    expect(r.waits).toEqual([]);
  });

  it("waits as long as a 429 says before trying again", async () => {
    const plan = buildImportPlan(files(2));
    const store = flakyStore({
      drops: 1,
      error: () =>
        new ApiErrorResponse(429, {
          code: "rate_limited",
          message: "slow down",
          details: { retry_after_secs: 30 },
        }),
    });
    const { deps } = fakeStore({ createNote: store.createNote });
    const r = recorder();
    const result = await applyImport(plan, { ...deps, wait: r.wait });
    expect(result.failed).toBe(0);
    expect(r.waits).toEqual([30_000]);
  });

  it("fails only the note a 4xx refuses, and moves straight on", async () => {
    const plan = buildImportPlan(files(3));
    const store = flakyStore({
      drops: 1,
      from: 2,
      lands: false,
      error: () => new ApiErrorResponse(413, { code: "invalid_input", message: "too large" }),
    });
    const { deps } = fakeStore({ createNote: store.createNote });
    const r = recorder();
    const result = await applyImport(plan, { ...deps, wait: r.wait });
    expect(result.created).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.failures).toEqual([{ path: "n1.md", message: "too large" }]);
    expect(r.waits).toEqual([]);
  });

  it("gives up a note after a few tries when the server keeps failing on it (500)", async () => {
    const plan = buildImportPlan(files(2));
    const { deps } = fakeStore();
    let tries = 0;
    const createNote: ImportApplyDeps["createNote"] = async (input) => {
      if (input.path !== "n0") return deps.createNote(input);
      tries++;
      throw new ApiErrorResponse(500, { code: "server_error", message: "it broke" });
    };
    const r = recorder();
    const result = await applyImport(plan, { ...deps, createNote, wait: r.wait });
    expect(result.failed).toBe(1);
    expect(result.failures).toEqual([{ path: "n0.md", message: "it broke" }]);
    expect(result.created).toBe(1);
    expect(tries).toBe(5);
    expect(r.waits).toEqual([1000, 2000, 4000, 8000]);
  });

  it("gives a 500 its own tries, not ones a gateway outage used up", async () => {
    // A restart: the proxy answers 502 for a while, then the fresh server
    // trips once before it settles.
    const plan = buildImportPlan(files(1));
    const errors = [
      ...Array.from(
        { length: 7 },
        () => new ApiErrorResponse(502, { code: "server_error", message: "bad gateway" }),
      ),
      new ApiErrorResponse(500, { code: "server_error", message: "it broke" }),
    ];
    const { deps } = fakeStore();
    const createNote: ImportApplyDeps["createNote"] = async (input) => {
      const err = errors.shift();
      if (err) throw err;
      return deps.createNote(input);
    };
    const r = recorder();
    const result = await applyImport(plan, { ...deps, createNote, wait: r.wait });
    expect(result.failed).toBe(0);
    expect(result.created).toBe(1);
  });

  it("calls itself stopped when an aborted create ends the run early", async () => {
    // The run is not told to stop, but a create comes back aborted: what is
    // left is neither made nor failed, so the run did not complete.
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
      { path: "zed.md", text: "Z" },
    ]);
    const { deps } = fakeStore();
    const updateMetadata = vi.fn(deps.updateMetadata);
    const createNote: ImportApplyDeps["createNote"] = async (input) => {
      if (input.path === "zed") throw new DOMException("The operation was aborted.", "AbortError");
      return deps.createNote(input);
    };
    const result = await applyImport(plan, { ...deps, createNote, updateMetadata });
    expect(result.created).toBe(2);
    expect(result.stopped).toBe(true);
    expect(updateMetadata).not.toHaveBeenCalled();
  });

  it("tries a link patch again too", async () => {
    const plan = buildImportPlan([
      { path: "Alpha.md", text: "---\ntype: project\n---\n" },
      { path: "decide.md", text: `---\ntype: decision\nproject: ${wl("Alpha")}\n---\n` },
    ]);
    const { deps, patched } = fakeStore();
    let drops = 2;
    const updateMetadata: ImportApplyDeps["updateMetadata"] = async (id, patch) => {
      if (drops-- > 0) throw offline();
      return deps.updateMetadata(id, patch);
    };
    const r = recorder();
    const result = await applyImport(plan, { ...deps, updateMetadata, wait: r.wait });
    expect(result.failures).toEqual([]);
    expect(result.refsResolved).toBe(1);
    expect(patched).toHaveLength(1);
    expect(r.waits).toEqual([1000, 2000]);
  });

  it("stops at once when stopped while waiting, and says the note may be in", async () => {
    const plan = buildImportPlan(files(4));
    const store = flakyStore({ drops: 100, from: 2 });
    const { deps } = fakeStore({ createNote: store.createNote });
    const controller = new AbortController();
    const result = await applyImport(plan, {
      ...deps,
      signal: controller.signal,
      wait: async () => controller.abort(),
    });
    expect(result.stopped).toBe(true);
    expect(result.created).toBe(1);
    expect(result.failed).toBe(0);
    expect(result.failures).toEqual([
      { path: "n1.md", message: expect.stringMatching(/may be in your notes/) },
    ]);
    expect(store.calls()).toBe(2);
  });

  it("stops when a create in flight is aborted, as a lock does", async () => {
    const plan = buildImportPlan(files(4));
    const controller = new AbortController();
    const { deps, notes } = fakeStore();
    let n = 0;
    const createNote: ImportApplyDeps["createNote"] = async (input) => {
      if (++n === 2) {
        controller.abort();
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      return deps.createNote(input);
    };
    const wait = vi.fn(async () => {});
    const result = await applyImport(plan, {
      ...deps,
      createNote,
      signal: controller.signal,
      wait,
    });
    expect(result.stopped).toBe(true);
    expect(result.created).toBe(1);
    expect(notes.size).toBe(1);
    expect(wait).not.toHaveBeenCalled();
    expect(n).toBe(2);
  });
});
