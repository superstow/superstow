import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { Access, RuleKind } from "@/lib/api/types";
import {
  type AccessRule,
  accessStateOf,
  needsShareConfirmation,
  parentLevelOf,
  privateWrite,
  resolveAccess,
  rulesFrom,
} from "@/lib/folders/sharing";

type Case = {
  name: string;
  rules: { key: string; kind: RuleKind; access: Access }[];
  path: string | null;
  expect: Access;
};

// The same file drives the Rust resolver's tests, so the two cannot disagree.
const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), "../../fixtures/access-resolution-cases.json"), "utf8"),
) as { cases: Case[] };

const toRules = (c: Case): AccessRule[] =>
  c.rules.map((r) => ({ folderPath: r.key, kind: r.kind, access: r.access }));

describe("resolveAccess (shared cases)", () => {
  it("has cases to run", () => {
    expect(fixture.cases.length).toBeGreaterThan(0);
  });
  for (const c of fixture.cases) {
    it(c.name, () => {
      expect(resolveAccess(c.path, toRules(c))).toBe(c.expect);
    });
  }
});

const rule = (folderPath: string, access: Access, kind: RuleKind = "folder"): AccessRule => ({
  folderPath,
  access,
  kind,
});

describe("resolveAccess for a folder", () => {
  it("ignores a note rule on the folder's own name, in either order", () => {
    const pair = [rule("work", "trusted"), rule("work", "private", "file")];
    for (const rules of [pair, [...pair].reverse()]) {
      expect(resolveAccess("work", rules, "folder")).toBe("trusted");
      // The note at that key is still decided by both, the more private first.
      expect(resolveAccess("work", rules)).toBe("private");
    }
  });

  it("falls back to the folder's parent when only a note rule is on its name", () => {
    const rules = [rule("box", "shared"), rule("box/work", "private", "file")];
    expect(resolveAccess("box/work", rules, "folder")).toBe("shared");
  });
});

describe("accessStateOf", () => {
  it("reports a row's own rule", () => {
    expect(accessStateOf("work", [rule("work", "trusted")])).toEqual({
      level: "trusted",
      own: true,
      from: null,
    });
  });

  it("reports where an inherited level comes from", () => {
    expect(accessStateOf("work/a", [rule("work", "shared")])).toEqual({
      level: "shared",
      own: false,
      from: "work",
    });
  });

  it("reports the private default with no source", () => {
    expect(accessStateOf("work", [])).toEqual({ level: "private", own: false, from: null });
  });

  it("does not take a folder rule for a note's own rule on the same key", () => {
    const rules = [rule("work/report", "trusted")];
    expect(accessStateOf("work/report", rules, "file").own).toBe(false);
    expect(accessStateOf("work/report", rules, "folder").own).toBe(true);
  });

  it("shows a note no more open than a more private folder rule at its key seals it", () => {
    for (const rules of [
      [rule("work/x", "trusted", "file"), rule("work/x", "private")],
      [rule("work/x", "private"), rule("work/x", "trusted", "file")],
    ]) {
      expect(accessStateOf("work/x", rules, "file")).toEqual({
        level: "private",
        own: true,
        from: null,
      });
    }
  });

  it("never lets a note's rule decide the folder of the same name", () => {
    const rules = [rule("work", "shared"), rule("work/x", "trusted", "file")];
    expect(accessStateOf("work/x", rules, "folder")).toEqual({
      level: "shared",
      own: false,
      from: "work",
    });
    expect(parentLevelOf("work/x", [...rules, rule("work/x", "private")], "folder")).toBe("shared");
  });
});

describe("parentLevelOf and privateWrite", () => {
  it("is what the row would have without its own rule", () => {
    const rules = [rule("work", "trusted"), rule("work/salaries", "private")];
    expect(parentLevelOf("work/salaries", rules)).toBe("trusted");
  });

  it("makes something private explicitly only when a parent would keep it readable", () => {
    expect(privateWrite("work/a", [rule("work", "shared")])).toBe("private");
    expect(privateWrite("work", [rule("work", "shared")])).toBeNull();
    expect(privateWrite("notes/x", [rule("notes/x", "trusted", "file")], "file")).toBeNull();
  });
});

describe("rulesFrom", () => {
  it("maps every setting, private ones included", () => {
    expect(
      rulesFrom([
        { folder_path: "a", access: "private", kind: "folder" },
        { folder_path: "a/b", access: "trusted", kind: "file" },
      ]),
    ).toEqual([rule("a", "private"), rule("a/b", "trusted", "file")]);
  });
});

describe("needsShareConfirmation", () => {
  it("asks from 25 notes up", () => {
    expect(needsShareConfirmation(24)).toBe(false);
    expect(needsShareConfirmation(25)).toBe(true);
  });
});
