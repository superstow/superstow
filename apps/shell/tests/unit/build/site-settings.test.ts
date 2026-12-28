// @vitest-environment node
/**
 * The public site's build refuses to ship without saying who runs it, where
 * the data lives and how to reach them. Other builds need none of it.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  productionEnv,
  REQUIRED_FOR_PUBLIC_SITE,
  siteSettingProblems,
} from "../../../build/site-settings";

const complete = {
  SUPERSTOW_PUBLIC_SITE: "1",
  ...Object.fromEntries(REQUIRED_FOR_PUBLIC_SITE.map((name) => [name, "set"])),
};

describe("siteSettingProblems", () => {
  it.each<[string, Record<string, string | undefined>, string[]]>([
    ["a build that is not the public site", {}, []],
    ["everything set", complete, []],
    [
      "one blank and one missing",
      { ...complete, VITE_HOSTING: " ", VITE_CONTACT: undefined },
      ["VITE_CONTACT is missing", "VITE_HOSTING is missing"],
    ],
    [
      "a fork's own source address",
      { ...complete, VITE_SOURCE_URL: "https://github.com/example/superstow" },
      [],
    ],
    [
      "the source address from before the repository moved",
      { ...complete, VITE_SOURCE_URL: "https://github.com/dparksy/superstow" },
      ["VITE_SOURCE_URL names the repository's old address; remove it"],
    ],
  ])("%s", (_name, env, problems) => {
    expect(siteSettingProblems(env)).toEqual(problems);
  });
});

describe("productionEnv", () => {
  it("layers Vite's files in order, and the process environment wins", async () => {
    const dir = await mkdtemp(join(tmpdir(), "site-env-"));
    try {
      await writeFile(join(dir, ".env"), "A=base\nB=base");
      await writeFile(join(dir, ".env.production.local"), "B=local\nC=local");
      const env = productionEnv(dir, { C: "process" });
      expect(env.A).toBe("base");
      expect(env.B).toBe("local");
      expect(env.C).toBe("process");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
