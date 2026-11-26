import { unzipSync, zipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";
import { type ExportNote, manifestToImportMap, zipExport } from "@/lib/notes/markdown-export";
import { buildImportPlan } from "@/lib/notes/markdown-import";
import { applyImport } from "@/lib/notes/markdown-import-apply";
import { readImportArchive, readPickedFolder } from "@/lib/notes/markdown-import-files";

/** A picked folder's entries, each read from the text given. */
const picked = (entries: ReadonlyArray<{ relativePath: string; text: string }>) =>
  readPickedFolder(
    entries.map(({ relativePath, text }) => ({ relativePath, read: async () => text })),
  );

const enc = new TextEncoder();

describe("readImportArchive", () => {
  it("extracts markdown entries and the manifest", () => {
    const zip = zipSync({
      "Alpha.md": enc.encode("---\ntype: project\n---\nA"),
      "notes/thought.md": enc.encode("a thought"),
      "image.png": enc.encode("not markdown"),
      "manifest.json": enc.encode(
        JSON.stringify({
          version: 1,
          notes: [{ id: "x", path: "Alpha", type: "project", refs: {} }],
        }),
      ),
    });
    const { files, manifest, hidden } = readImportArchive(zip);
    expect(hidden).toBe(0);
    expect(files.map((f) => f.path).sort()).toEqual(["Alpha.md", "notes/thought.md"]);
    expect(manifest?.notes[0]?.id).toBe("x");
  });

  it("keeps an empty markdown file as an empty note, and skips directory entries", () => {
    const zip = zipSync({
      "vault/empty.md": new Uint8Array(0),
      "vault/sub/": new Uint8Array(0),
      "vault/sub/full.md": enc.encode("x"),
    });
    const { files } = readImportArchive(zip);
    expect(files.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: "vault/empty.md", text: "" },
      { path: "vault/sub/full.md", text: "x" },
    ]);
  });

  it("returns a null manifest when none is present", () => {
    const zip = zipSync({ "Alpha.md": enc.encode("x") });
    expect(readImportArchive(zip).manifest).toBeNull();
  });

  it("keeps a zipped folder as a folder", () => {
    const zip = zipSync({
      "trading/setups/breakout.md": enc.encode("a"),
      "trading/journal/monday.md": enc.encode("b"),
    });
    const { files } = readImportArchive(zip);
    expect(files.map((f) => f.path).sort()).toEqual([
      "trading/journal/monday.md",
      "trading/setups/breakout.md",
    ]);
  });

  it("keeps the folders of an export whose notes all sit in one folder", () => {
    const zip = zipSync({
      "work/plan.md": enc.encode("a"),
      "work/sub/todo.md": enc.encode("b"),
      "manifest.json": enc.encode(JSON.stringify({ version: 1, notes: [] })),
    });
    const { files, manifest } = readImportArchive(zip);
    expect(files.map((f) => f.path).sort()).toEqual(["work/plan.md", "work/sub/todo.md"]);
    expect(manifest).not.toBeNull();
  });

  it("drops the folder an export was re-zipped in, recognised by its manifest", () => {
    const zip = zipSync({
      "superstow-export/Alpha.md": enc.encode("a"),
      "superstow-export/work/plan.md": enc.encode("b"),
      "superstow-export/manifest.json": enc.encode(
        JSON.stringify({ version: 1, notes: [{ id: "x", path: "Alpha", refs: {} }] }),
      ),
    });
    const { files, manifest } = readImportArchive(zip);
    expect(files.map((f) => f.path).sort()).toEqual(["Alpha.md", "work/plan.md"]);
    expect(manifest?.notes[0]?.id).toBe("x");
  });

  it("drops the export folder when the zip names its entries with a leading slash", () => {
    const zip = zipSync({
      "/my-export/Alpha.md": enc.encode("a"),
      "/my-export/manifest.json": enc.encode(
        JSON.stringify({ version: 1, notes: [{ id: "x", path: "Alpha", refs: {} }] }),
      ),
    });
    const { files, manifest } = readImportArchive(zip);
    expect(files.map((f) => f.path)).toEqual(["Alpha.md"]);
    expect(manifest?.notes[0]?.id).toBe("x");
  });

  it("imports a zipped folder whose own name starts with a dot", () => {
    const zip = zipSync({
      ".notes/plan.md": enc.encode("kept"),
      ".notes/sub/a.md": enc.encode("kept too"),
      ".notes/.git/x.md": enc.encode("hidden"),
    });
    const { files, hidden } = readImportArchive(zip);
    expect(files.map((f) => f.path).sort()).toEqual([".notes/plan.md", ".notes/sub/a.md"]);
    expect(hidden).toBe(1);
  });

  it("imports a note an export's manifest lists, even under a dot-named folder", () => {
    const zip = zipSync({
      ".notes/top.md": enc.encode("listed"),
      "work/plan.md": enc.encode("listed too"),
      ".trash/x.md": enc.encode("not listed"),
      "manifest.json": enc.encode(
        JSON.stringify({
          version: 1,
          notes: [
            { id: "a", path: ".notes/top", refs: {} },
            { id: "b", path: "work/plan", refs: {} },
          ],
        }),
      ),
    });
    const { files, hidden } = readImportArchive(zip);
    expect(files.map((f) => f.path).sort()).toEqual([".notes/top.md", "work/plan.md"]);
    expect(hidden).toBe(1);
  });

  it("imports a listed dot-named note from an export re-zipped in a folder", () => {
    const zip = zipSync({
      "my-export/.notes/top.md": enc.encode("listed"),
      "my-export/.trash/x.md": enc.encode("not listed"),
      "my-export/manifest.json": enc.encode(
        JSON.stringify({ version: 1, notes: [{ id: "a", path: ".notes/top", refs: {} }] }),
      ),
    });
    const { files, hidden } = readImportArchive(zip);
    expect(files.map((f) => f.path)).toEqual([".notes/top.md"]);
    expect(hidden).toBe(1);
  });

  it("keeps the top folder when its manifest.json is not a superstow export", () => {
    const zip = zipSync({
      "vault/plan.md": enc.encode("a"),
      "vault/manifest.json": enc.encode(JSON.stringify({ name: "some other tool" })),
    });
    const { files, manifest } = readImportArchive(zip);
    expect(files.map((f) => f.path)).toEqual(["vault/plan.md"]);
    expect(manifest).toBeNull();
  });
});

describe("re-importing an export", () => {
  const notes: ExportNote[] = [
    { id: "n1", path: "work/plan", frontmatter: {}, body: "plan" },
    { id: "n2", path: "work/sub/todo", frontmatter: {}, body: "todo" },
  ];

  async function reimport(zip: Uint8Array) {
    const { files, manifest } = readImportArchive(zip);
    const created: string[] = [];
    const result = await applyImport(buildImportPlan(files), {
      manifest: manifest ? manifestToImportMap(manifest) : undefined,
      createNote: async ({ path }) => {
        created.push(path);
        return `new-${created.length}`;
      },
      updateMetadata: async () => {},
    });
    return { result, created };
  }

  it("finds every note already present, even when all sit in one folder", async () => {
    const { result, created } = await reimport(zipExport(notes));
    expect(created).toEqual([]);
    expect(result.created).toBe(0);
    expect(result.skipped).toBe(notes.length);
  });

  it("does the same for an export re-zipped inside a folder", async () => {
    const inner = unzipSync(zipExport(notes));
    const rezipped = zipSync(
      Object.fromEntries(Object.entries(inner).map(([k, v]) => [`my-export/${k}`, v])),
    );
    const { result, created } = await reimport(rezipped);
    expect(created).toEqual([]);
    expect(result.skipped).toBe(notes.length);
  });
});

describe("readPickedFolder", () => {
  it("keeps markdown files under the picked folder", async () => {
    const { files } = await picked([
      { relativePath: "vault/a.md", text: "A" },
      { relativePath: "vault/sub/b.markdown", text: "B" },
      { relativePath: "vault/c.png", text: "x" },
    ]);
    expect(files).toEqual([
      { path: "vault/a.md", text: "A" },
      { path: "vault/sub/b.markdown", text: "B" },
    ]);
  });

  it("keeps the picked folder with its subfolders nested inside it", async () => {
    const { files } = await picked([
      { relativePath: "trading/setups/breakout.md", text: "a" },
      { relativePath: "trading/journal/monday.md", text: "b" },
    ]);
    expect(files.map((f) => f.path)).toEqual([
      "trading/setups/breakout.md",
      "trading/journal/monday.md",
    ]);
  });

  it("imports a picked folder whose own name starts with a dot", async () => {
    const { files, hidden } = await picked([
      { relativePath: ".notes/plan.md", text: "kept" },
      { relativePath: ".notes/.git/x.md", text: "hidden" },
    ]);
    expect(files.map((f) => f.path)).toEqual([".notes/plan.md"]);
    expect(hidden).toBe(1);
  });

  /**
   * A vault's attachments can be most of its size. Picking by name and path
   * first means a png, a pdf or another tool's hidden folder is never read.
   */
  it("reads only the markdown it keeps, by name and path alone", async () => {
    const entry = (relativePath: string) => ({
      relativePath,
      read: vi.fn(async () => `text of ${relativePath}`),
    });
    const kept = entry("vault/plan.md");
    const skipped = [
      entry("vault/photo.png"),
      entry("vault/attachments/scan.pdf"),
      entry("vault/.git/notes.md"),
      entry("vault/.trash/old.md"),
    ];
    const { files, hidden } = await readPickedFolder([...skipped, kept]);
    expect(files).toEqual([{ path: "vault/plan.md", text: "text of vault/plan.md" }]);
    expect(hidden).toBe(2);
    expect(kept.read).toHaveBeenCalledTimes(1);
    for (const e of skipped) expect(e.read).not.toHaveBeenCalled();
  });
});

describe("hidden folders", () => {
  const HIDDEN = [
    "vault/.editor-settings/workspace.md",
    "vault/.git/notes.md",
    "vault/.trash/1788829311570/personal/fitness/test.md",
    "vault/notes/.draft.md",
  ];

  it("skips any file with a dot segment in a picked folder, and counts it", async () => {
    const { files, hidden } = await picked([
      ...HIDDEN.map((relativePath) => ({ relativePath, text: "x" })),
      { relativePath: "vault/notes/plan.md", text: "kept" },
    ]);
    expect(files).toEqual([{ path: "vault/notes/plan.md", text: "kept" }]);
    expect(hidden).toBe(HIDDEN.length);
  });

  it("does the same for a .zip", () => {
    const zip = zipSync({
      ...Object.fromEntries(HIDDEN.map((name) => [name, enc.encode("x")])),
      "vault/notes/plan.md": enc.encode("kept"),
    });
    const { files, hidden } = readImportArchive(zip);
    expect(files.map((f) => f.path)).toEqual(["vault/notes/plan.md"]);
    expect(hidden).toBe(HIDDEN.length);
  });

  it("skips a hidden folder at the root of a zip made from a folder's contents", () => {
    const zip = zipSync({
      ".trash/old.md": enc.encode("x"),
      "notes/plan.md": enc.encode("kept"),
      "top.md": enc.encode("kept too"),
    });
    const { files, hidden } = readImportArchive(zip);
    expect(files.map((f) => f.path).sort()).toEqual(["notes/plan.md", "top.md"]);
    expect(hidden).toBe(1);
  });

  it("keeps a dot inside a name, which is not a hidden segment", async () => {
    const { files, hidden } = await picked([{ relativePath: "vault/v1.2 notes.md", text: "x" }]);
    expect(files).toHaveLength(1);
    expect(hidden).toBe(0);
  });
});
