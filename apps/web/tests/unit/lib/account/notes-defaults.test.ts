import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  _resetNotesDefaultsForTests,
  FALLBACK_DEFAULT_TYPE,
  readDefaultType,
  resolveDefaultType,
  writeDefaultType,
} from "@/lib/account/notes-defaults";

describe("notes-defaults (notes.defaultType profile slot)", () => {
  beforeEach(_resetNotesDefaultsForTests);
  afterEach(_resetNotesDefaultsForTests);

  it("falls back to capture when nothing is stored", () => {
    expect(readDefaultType()).toBe(FALLBACK_DEFAULT_TYPE);
    expect(FALLBACK_DEFAULT_TYPE).toBe("capture");
  });

  it("persists and reads back the chosen default type", () => {
    writeDefaultType("decision");
    expect(readDefaultType()).toBe("decision");
  });

  it("resolves a known stored type against the registry", () => {
    writeDefaultType("meeting");
    const known = new Set(["capture", "decision", "meeting"]);
    expect(resolveDefaultType(known)).toBe("meeting");
  });

  it("resolves an unknown stored type back to capture", () => {
    writeDefaultType("ghost");
    const known = new Set(["capture", "decision"]);
    expect(resolveDefaultType(known)).toBe("capture");
  });

  it("accepts a Map of known types (the registry's `types` map)", () => {
    writeDefaultType("project");
    const known = new Map([["project", {}]]);
    expect(resolveDefaultType(known)).toBe("project");
  });

  it("falls back when the stored blob is corrupt", () => {
    localStorage.setItem("mondview.notes-defaults.v1", "{not json");
    expect(readDefaultType()).toBe("capture");
  });
});
