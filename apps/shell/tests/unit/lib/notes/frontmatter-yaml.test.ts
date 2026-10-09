import { describe, expect, it } from "vitest";
import { frontmatterToYaml, parseFrontmatterYaml } from "@/lib/notes/frontmatter-yaml";

const ok = (text: string) => {
  const r = parseFrontmatterYaml(text);
  if (!r.ok) throw new Error(r.error);
  return r.frontmatter;
};
const err = (text: string) => {
  const r = parseFrontmatterYaml(text);
  if (r.ok) throw new Error("expected a refusal");
  return r.error;
};

describe("parseFrontmatterYaml", () => {
  it("reads a mapping verbatim, a `type` key included", () => {
    expect(ok("type: meeting\nstatus: draft\ntags: [a, b]\ncount: 3\ndone: false\n")).toEqual({
      type: "meeting",
      status: "draft",
      tags: ["a", "b"],
      count: 3,
      done: false,
    });
  });

  it("treats blank text as an empty mapping", () => {
    expect(ok("")).toEqual({});
    expect(ok("  \n")).toEqual({});
  });

  it("round-trips typical values unchanged, so an untouched blur saves nothing", () => {
    const fm = { date: "2026-01-01", n: "123", yes: "true", note: "a: b # c" };
    expect(ok(frontmatterToYaml(fm))).toEqual(fm);
  });

  it("keeps a key named __proto__ as a key", () => {
    expect(Object.keys(ok("__proto__: x\n"))).toEqual(["__proto__"]);
  });

  it("refuses what the server would refuse, instead of letting the save fail", () => {
    expect(err("status: [unclosed")).toMatch(/Not valid YAML/);
    expect(err("- a\n- b\n")).toMatch(/key: value/);
    expect(err("bad.key: x\n")).toMatch(/usable key/);
    expect(err("1st: x\n")).toMatch(/usable key/);
    expect(err("meta:\n  nested: 1\n")).toMatch(/nested/);
    expect(err("n: .inf\n")).toMatch(/usable number/);
    expect(err("mixed: [1, true]\n")).toMatch(/list items must be text/);
    expect(err("gap: [a, null]\n")).toMatch(/list items must be text/);
    expect(err(`many: [${Array.from({ length: 33 }, (_, i) => `t${i}`).join(", ")}]\n`)).toMatch(
      /more than 32/,
    );
    expect(err(`big: ${"é".repeat(40_000)}\n`)).toMatch(/64 KB/);
  });
});
