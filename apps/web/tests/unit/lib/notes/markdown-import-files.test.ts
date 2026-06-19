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
    const { files, manifest } = readImportArchive(zip);
    expect(files.map((f) => f.path).sort()).toEqual(["Alpha.md", "notes/thought.md"]);
    expect(manifest?.notes[0]?.id).toBe("x");
  });

  it("returns a null manifest when none is present", () => {
    const zip = zipSync({ "Alpha.md": enc.encode("x") });
    expect(readImportArchive(zip).manifest).toBeNull();
  });
});

describe("filesFromEntries", () => {
  it("keeps markdown files and strips the leading folder", () => {
    const files = filesFromEntries([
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
