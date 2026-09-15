import { describe, expect, it } from "vitest";
import { isNavigableNoteId } from "@/lib/notes/ref-target";

describe("isNavigableNoteId", () => {
  it("accepts the project's note-id shape (prefix + hex suffix)", () => {
    expect(isNavigableNoteId("note-001")).toBe(true);
    expect(isNavigableNoteId("note-a1b2c3d4")).toBe(true);
  });

  it("accepts plain alphanumeric ids", () => {
    expect(isNavigableNoteId("abc123")).toBe(true);
    expect(isNavigableNoteId("a")).toBe(true);
  });

  it("accepts hyphens and underscores", () => {
    expect(isNavigableNoteId("note_with-mixed_chars-42")).toBe(true);
  });

  it("rejects path-traversal attempts", () => {
    expect(isNavigableNoteId("../signout")).toBe(false);
    expect(isNavigableNoteId("..")).toBe(false);
    expect(isNavigableNoteId("./relative")).toBe(false);
    expect(isNavigableNoteId("a/b")).toBe(false);
  });

  it("rejects query and fragment injection", () => {
    expect(isNavigableNoteId("id?logout=1")).toBe(false);
    expect(isNavigableNoteId("id#fragment")).toBe(false);
    expect(isNavigableNoteId("id&foo=bar")).toBe(false);
  });

  it("rejects whitespace and control characters", () => {
    expect(isNavigableNoteId(" leading")).toBe(false);
    expect(isNavigableNoteId("trailing ")).toBe(false);
    expect(isNavigableNoteId("with space")).toBe(false);
    expect(isNavigableNoteId("with\ttab")).toBe(false);
    expect(isNavigableNoteId("with\nnewline")).toBe(false);
  });

  it("rejects empty string", () => {
    expect(isNavigableNoteId("")).toBe(false);
  });

  it("rejects overlong ids", () => {
    expect(isNavigableNoteId("a".repeat(256))).toBe(true);
    expect(isNavigableNoteId("a".repeat(257))).toBe(false);
  });

  it("rejects encoded path traversal", () => {
    // Percent-encoded forms still contain `%` which isn't in the allow-list.
    expect(isNavigableNoteId("%2e%2e/admin")).toBe(false);
  });
});
