import { describe, expect, it } from "vitest";
import type { FrontmatterValue } from "@/lib/api/types";
import {
  frontmatterToYaml,
  parseFrontmatterYaml,
  parseValueText,
  valueText,
} from "@/lib/notes/frontmatter-yaml";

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

// One property's value as the properties list shows it, and back.
describe("valueText and parseValueText", () => {
  const read = (text: string) => {
    const r = parseValueText("k", text);
    if ("error" in r) throw new Error(r.error);
    return r.value;
  };

  it.each<[string, FrontmatterValue]>([
    ["text", "draft"],
    ["text that reads as a number", "2"],
    ["text that reads as true", "true"],
    ["text that reads as nothing", "null"],
    ["text with spaces at its ends", " padded "],
    ["text that starts like a list", "[draft] notes"],
    ["text in quotes", '"quoted"'],
    ["a link", "[\u005bApollo]]"],
    ["empty text", ""],
    ["a number", 3.5],
    ["a negative number", -2],
    ["true", true],
    ["false", false],
    ["nothing", null],
    ["a list", ["a", "b"]],
    ["an empty list", []],
    ["a list whose items hold commas", ["a, b", "c"]],
    ["a list of links", ["[\u005bApollo]]", "[\u005bGemini]]"]],
    ["a list of text that reads as numbers", ["1", "2"]],
  ])("shows %s as one line of text that reads back the same", (_, value) => {
    const text = valueText(value);
    expect(text).not.toBeNull();
    expect(text).not.toMatch(/[\r\n]/);
    expect(read(text ?? "")).toEqual(value);
  });

  // A list box holds one line and drops the breaks typed or pasted into it,
  // so a value on several lines is left to the YAML, which keeps them.
  it.each<[string, FrontmatterValue]>([
    ["text on two lines", "one\ntwo"],
    ["text with a carriage return", "one\r\ntwo"],
    ["a list with an item on two lines", ["one\ntwo", "three"]],
  ])("has no one-line text for %s", (_, value) => {
    expect(valueText(value)).toBeNull();
  });

  it.each<[string, FrontmatterValue]>([
    ["draft", "draft"],
    ["  draft  ", "draft"],
    ["2", 2],
    ["true", true],
    ["", null],
    ["[a, b]", ["a", "b"]],
    ['"2"', "2"],
    ["Note: see this", "Note: see this"],
    ["# heading", "# heading"],
    ["[\u005bApollo]]", "[\u005bApollo]]"],
    [".inf", ".inf"],
  ])("reads %j as typed", (text, value) => {
    expect(read(text)).toEqual(value);
  });

  it("refuses a list it cannot store, saying how to write one", () => {
    expect(parseValueText("tags", "[unclosed")).toEqual({
      error: expect.stringMatching(/\[one, two\]/),
    });
    expect(parseValueText("tags", "[1, true]")).toEqual({
      error: expect.stringMatching(/list items must be text/),
    });
  });
});
