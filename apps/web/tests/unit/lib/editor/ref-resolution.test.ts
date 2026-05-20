import { afterEach, describe, expect, it } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import {
  _resetCacheForTests,
  invalidate,
  resolve,
  resolveDisplayName,
  warmCache,
} from "@/lib/editor/ref-resolution";

function makeNote(id: string, path: string | null = null): NoteMetadata {
  return {
    note_id: id,
    type: "capture",
    title_ciphertext: "",
    path,
    frontmatter: {},
    structure: null,
    created_at: "",
    updated_at: "",
    deleted_at: null,
  };
}

describe("ref-resolution", () => {
  afterEach(() => _resetCacheForTests());

  it("resolve returns null for an unknown note id before any warmCache", () => {
    expect(resolve("unknown-id")).toBeNull();
  });

  it("warmCache + resolve returns the display name", () => {
    const notes = [makeNote("note-001", "folder/my-note")];
    warmCache(notes);
    expect(resolve("note-001")).toBe("my-note");
  });

  it("warmCache merges entries additively (no clobber across disjoint calls)", () => {
    // Two composers — each calling warmCache with a different subset of
    // availableNotes — must not wipe each other's entries.
    warmCache([makeNote("note-a", "old/name")]);
    expect(resolve("note-a")).toBe("name");
    warmCache([makeNote("note-b", "new/other")]);
    expect(resolve("note-a")).toBe("name");
    expect(resolve("note-b")).toBe("other");
  });

  it("warmCache overwrites the prior name when the same id is warmed again (rename wins)", () => {
    warmCache([makeNote("note-a", "folder/old-name")]);
    expect(resolve("note-a")).toBe("old-name");
    warmCache([makeNote("note-a", "folder/new-name")]);
    expect(resolve("note-a")).toBe("new-name");
  });

  it("invalidate removes a specific entry", () => {
    warmCache([makeNote("note-x", "folder/note-x"), makeNote("note-y", "folder/note-y")]);
    invalidate("note-x");
    expect(resolve("note-x")).toBeNull();
    expect(resolve("note-y")).toBe("note-y");
  });

  it("resolve still returns null after invalidate of missing id", () => {
    warmCache([makeNote("note-z", "z")]);
    invalidate("note-does-not-exist");
    expect(resolve("note-z")).toBe("z");
  });

  describe("resolveDisplayName", () => {
    it("returns the last path segment when path is set", () => {
      expect(resolveDisplayName(makeNote("x", "a/b/my-note"))).toBe("my-note");
    });

    it("handles a single-segment path", () => {
      expect(resolveDisplayName(makeNote("x", "just-a-name"))).toBe("just-a-name");
    });

    it("strips leading slashes from the path", () => {
      expect(resolveDisplayName(makeNote("x", "/leading/slash"))).toBe("slash");
    });

    it("falls back to 'Note XXXX' when path is null", () => {
      const note = makeNote("abcd1234");
      expect(resolveDisplayName(note)).toBe("Note 1234");
    });

    it("falls back to 'Note XXXX' when path is empty string", () => {
      const note = makeNote("abcdef", "");
      expect(resolveDisplayName(note)).toBe("Note cdef");
    });
  });
});
