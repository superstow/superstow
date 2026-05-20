import { describe, expect, it } from "vitest";
import type { NoteMetadata } from "@/lib/api/types";
import {
  composerDisplayName,
  displayNameFromPath,
  noteDisplayName,
} from "@/lib/notes/display-name";

function makeMeta(overrides: Partial<NoteMetadata> = {}): NoteMetadata {
  return {
    note_id: "note-abcd1234",
    type: "reference",
    title_ciphertext: "",
    path: null,
    frontmatter: {},
    structure: null,
    created_at: "2026-05-20T00:00:00Z",
    updated_at: "2026-05-20T00:00:00Z",
    deleted_at: null,
    ...overrides,
  };
}

describe("displayNameFromPath", () => {
  it("returns the trailing segment of a slash-separated path", () => {
    expect(displayNameFromPath("folder/sub/name")).toBe("name");
  });

  it("returns null for null", () => {
    expect(displayNameFromPath(null)).toBeNull();
  });

  it("returns null for the empty string", () => {
    expect(displayNameFromPath("")).toBeNull();
  });

  it("trims whitespace inside segments (locks the consistent-trim behaviour)", () => {
    // This locks a deliberate behaviour change from the displayName DRY
    // refactor: before, two of the four call sites returned " name "
    // verbatim (with spaces); after, all four sites trim. The new
    // behaviour matches the sidebar tree's long-standing behaviour and
    // is the consistent end-state.
    expect(displayNameFromPath("folder/ name ")).toBe("name");
  });

  it("skips empty segments produced by leading/trailing/double slashes", () => {
    expect(displayNameFromPath("//a//b//")).toBe("b");
  });

  it("returns the only segment for a path with no slashes", () => {
    expect(displayNameFromPath("just-a-name")).toBe("just-a-name");
  });

  it("strips a leading slash and returns the trailing segment", () => {
    expect(displayNameFromPath("/leading/slash")).toBe("slash");
  });
});

describe("noteDisplayName", () => {
  it("returns the path tail when path is set", () => {
    expect(noteDisplayName(makeMeta({ path: "captures/2026-05-20" }))).toBe("2026-05-20");
  });

  it("falls back to 'Note XXXX' (id tail) when path is null", () => {
    expect(noteDisplayName(makeMeta({ note_id: "note-abcd1234" }))).toBe("Note 1234");
  });

  it("falls back when path is the empty string", () => {
    expect(noteDisplayName(makeMeta({ path: "", note_id: "note-cafe" }))).toBe("Note cafe");
  });
});

describe("composerDisplayName", () => {
  it("returns the path tail when path is set", () => {
    expect(composerDisplayName(makeMeta({ path: "composers/code-review" }))).toBe("code-review");
  });

  it("falls back to 'Composer XXXX' (id tail) when path is null", () => {
    expect(composerDisplayName(makeMeta({ note_id: "composer-beefdead" }))).toBe("Composer dead");
  });
});
