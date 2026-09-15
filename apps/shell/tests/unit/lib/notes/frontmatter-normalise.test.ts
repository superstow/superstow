import { describe, expect, it } from "vitest";
import { applyNormalise } from "@/lib/notes/frontmatter-normalise";
import { type SchemaResolver, validateNote } from "@/lib/notes/frontmatter-validate";
import { buildRegistry } from "@/lib/notes/registry";
import { LEGACY_KEY, readLegacy } from "@/lib/notes/schemas";

const registry = buildRegistry([]);
const resolver: SchemaResolver = { schemaFor: (t) => registry.types.get(t) ?? null };

describe("applyNormalise", () => {
  it("clears an out-of-enum value and an empty optional", () => {
    const fm = { status: "maybe", date: "2026-01-01", source: "" };
    const issues = validateNote("decision", fm, resolver).issues;
    const next = applyNormalise(fm, issues);
    expect("status" in next).toBe(false); // out-of-enum cleared
    expect("source" in next).toBe(false); // empty optional cleared
    expect(next.date).toBe("2026-01-01"); // untouched
  });

  it("shelves an unknown field under _legacy rather than dropping it", () => {
    const fm = { date: "2026-01-01", foo: "bar" };
    const issues = validateNote("capture", fm, resolver).issues;
    const next = applyNormalise(fm, issues);
    expect("foo" in next).toBe(false);
    expect(readLegacy(next).foo).toBe("bar");
  });

  it("merges into an existing _legacy carry-over", () => {
    const fm = { date: "2026-01-01", foo: "bar", _legacy: JSON.stringify({ old: "kept" }) };
    const issues = validateNote("capture", fm, resolver).issues;
    const legacy = readLegacy(applyNormalise(fm, issues));
    expect(legacy.old).toBe("kept");
    expect(legacy.foo).toBe("bar");
  });

  it("shelves a __proto__-named orphan without dropping it or polluting", () => {
    // JSON.parse to get a real own `__proto__` key (a literal would set the proto).
    const fm = JSON.parse('{"date":"2026-01-01","__proto__":"evil"}');
    const issues = validateNote("capture", fm, resolver).issues;
    const next = applyNormalise(fm, issues);
    // Shelved into the _legacy JSON string (asserted on the raw string to avoid
    // the __proto__ accessor ambiguity), not dropped.
    expect(String(next[LEGACY_KEY])).toContain('"__proto__":"evil"');
    // No prototype pollution from the shelving.
    expect("evil" in ({} as Record<string, unknown>)).toBe(false);
  });

  it("leaves non-auto-fixable issues untouched (missing required survives)", () => {
    const fm = { date: "2026-01-01" }; // decision needs status
    const issues = validateNote("decision", fm, resolver).issues;
    const next = applyNormalise(fm, issues);
    expect(next).toEqual(fm); // nothing to apply
  });

  it("leaves zero auto-fixable issues after applying (the round-trip property)", () => {
    const fm = { status: "maybe", date: "2026-01-01", source: "", foo: "bar" };
    const next = applyNormalise(fm, validateNote("decision", fm, resolver).issues);
    const remaining = validateNote("decision", next, resolver);
    expect(remaining.issues.every((i) => i.normalise === undefined)).toBe(true);
  });
});

describe("to_list — scalars from vaults written elsewhere", () => {
  it("splits a comma-separated scalar into a clean list", () => {
    const out = applyNormalise({ tags: "one, two ,three" }, [
      {
        key: "tags",
        kind: "wrong_type",
        severity: "hard",
        message: "tags must be a list",
        normalise: { action: "to_list", key: "tags" },
      },
    ]);
    expect(out.tags).toEqual(["one", "two", "three"]);
  });

  it("makes a single scalar a one-item list", () => {
    const out = applyNormalise({ tags: "one" }, [
      {
        key: "tags",
        kind: "wrong_type",
        severity: "hard",
        message: "tags must be a list",
        normalise: { action: "to_list", key: "tags" },
      },
    ]);
    expect(out.tags).toEqual(["one"]);
  });

  it("clears a value that is nothing but separators", () => {
    // An empty list says less than the key being absent.
    const out = applyNormalise({ tags: " , , " }, [
      {
        key: "tags",
        kind: "wrong_type",
        severity: "hard",
        message: "tags must be a list",
        normalise: { action: "to_list", key: "tags" },
      },
    ]);
    expect(out.tags).toBeUndefined();
  });

  it("leaves a non-string alone", () => {
    const out = applyNormalise({ tags: 7 }, [
      {
        key: "tags",
        kind: "wrong_type",
        severity: "hard",
        message: "tags must be a list",
        normalise: { action: "to_list", key: "tags" },
      },
    ]);
    expect(out.tags).toBe(7);
  });
});
