import { describe, expect, it } from "vitest";
import { coerceFieldValue, displayFieldValue, orphanKeys, SCHEMAS } from "@/lib/notes/schemas";

describe("frontmatter schemas", () => {
  it("orphanKeys flags fields not declared by the target type", () => {
    const orphans = orphanKeys({ status: "active", random_field: "x" }, "project");
    expect(orphans).toEqual(["random_field"]);
  });

  it("orphanKeys returns empty when every key is declared", () => {
    const orphans = orphanKeys({ status: "accepted", date: "2026-05-17" }, "decision");
    expect(orphans).toEqual([]);
  });

  it("coerceFieldValue trims and returns null for empty non-tags input", () => {
    const field = SCHEMAS.capture.fields.find((f) => f.key === "source");
    if (!field) throw new Error("capture.source field missing from schema");
    expect(coerceFieldValue(field, "  browser  ")).toBe("browser");
    expect(coerceFieldValue(field, "")).toBeNull();
  });

  it("coerceFieldValue splits tag input on comma and drops empties", () => {
    const field = SCHEMAS.decision.fields.find((f) => f.key === "tags");
    if (!field) throw new Error("decision.tags field missing from schema");
    expect(coerceFieldValue(field, "alice, bob ,  ,carol")).toEqual(["alice", "bob", "carol"]);
    expect(coerceFieldValue(field, "")).toEqual([]);
  });

  it("displayFieldValue joins arrays with comma-space and stringifies primitives", () => {
    expect(displayFieldValue(["a", "b"])).toBe("a, b");
    expect(displayFieldValue("hello")).toBe("hello");
    expect(displayFieldValue(null)).toBe("");
    expect(displayFieldValue(undefined)).toBe("");
    expect(displayFieldValue(42)).toBe("42");
  });
});
