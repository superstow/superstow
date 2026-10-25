import { zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { filesFromEntries, readImportArchive } from "@/lib/notes/markdown-import-files";

const enc = new TextEncoder();

describe("readImportArchive", () => {
  it("extracts markdown entries and the manifest, dropping the top folder", () => {
    const zip = zipSync({
      "my-vault/Alpha.md": enc.encode("---\ntype: project\n---\nA"),
      "my-vault/notes/thought.md": enc.encode("a thought"),
      "my-vault/image.png": enc.encode("not markdown"),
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
      { path: "empty.md", text: "" },
      { path: "sub/full.md", text: "x" },
    ]);
  });

  it("returns a null manifest when none is present", () => {
    const zip = zipSync({ "Alpha.md": enc.encode("x") });
    expect(readImportArchive(zip).manifest).toBeNull();
  });
});

describe("filesFromEntries", () => {
  it("keeps markdown files and strips the leading folder", () => {
    const { files } = filesFromEntries([
      { relativePath: "vault/a.md", text: "A" },
      { relativePath: "vault/sub/b.markdown", text: "B" },
      { relativePath: "vault/c.png", text: "x" },
    ]);
    expect(files).toEqual([
      { path: "a.md", text: "A" },
      { path: "sub/b.markdown", text: "B" },
    ]);
  });
});

describe("hidden folders", () => {
  const HIDDEN = [
    "vault/.editor-settings/workspace.md",
    "vault/.git/notes.md",
    "vault/.mondview/trash/1788829311570/personal/fitness/test.md",
    "vault/notes/.draft.md",
  ];

  it("skips any file with a dot segment in a picked folder, and counts it", () => {
    const { files, hidden } = filesFromEntries([
      ...HIDDEN.map((relativePath) => ({ relativePath, text: "x" })),
      { relativePath: "vault/notes/plan.md", text: "kept" },
    ]);
    expect(files).toEqual([{ path: "notes/plan.md", text: "kept" }]);
    expect(hidden).toBe(HIDDEN.length);
  });

  it("does the same for a .zip", () => {
    const zip = zipSync({
      ...Object.fromEntries(HIDDEN.map((name) => [name, enc.encode("x")])),
      "vault/notes/plan.md": enc.encode("kept"),
    });
    const { files, hidden } = readImportArchive(zip);
    expect(files.map((f) => f.path)).toEqual(["notes/plan.md"]);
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

  it("keeps a dot inside a name, which is not a hidden segment", () => {
    const { files, hidden } = filesFromEntries([
      { relativePath: "vault/v1.2 notes.md", text: "x" },
    ]);
    expect(files).toHaveLength(1);
    expect(hidden).toBe(0);
  });
});
