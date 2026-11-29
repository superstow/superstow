/**
 * The public site's build refuses to ship without saying who runs it, where
 * the data lives and how to reach them. Other builds need none of it.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  missingSiteSettings,
  parseEnvFile,
  productionEnv,
  REQUIRED_FOR_PUBLIC_SITE,
  SOURCE_SETTING,
} from "../../../build/site-settings";

const complete = Object.fromEntries(
  [...REQUIRED_FOR_PUBLIC_SITE, SOURCE_SETTING].map((name) => [name, "set"]),
);

describe("missingSiteSettings", () => {
  it("asks nothing of a build that is not the public site", () => {
    expect(missingSiteSettings({})).toEqual([]);
  });

  it("names every missing or blank setting for the public site", () => {
    expect(
      missingSiteSettings({
        SUPERSTOW_PUBLIC_SITE: "1",
        ...complete,
        VITE_HOSTING: " ",
        VITE_CONTACT: undefined,
      }),
    ).toEqual(["VITE_CONTACT", "VITE_HOSTING"]);
  });

  it("passes a public build with everything set", () => {
    expect(missingSiteSettings({ SUPERSTOW_PUBLIC_SITE: "1", ...complete })).toEqual([]);
  });

  it("needs no source address while the source is private", () => {
    const { VITE_SOURCE_URL: _, ...rest } = complete;
    expect(missingSiteSettings({ SUPERSTOW_PUBLIC_SITE: "1", ...rest }, false)).toEqual([]);
  });

  it("needs the source address once the source is public", () => {
    const { VITE_SOURCE_URL: _, ...rest } = complete;
    expect(missingSiteSettings({ SUPERSTOW_PUBLIC_SITE: "1", ...rest }, true)).toEqual([
      "VITE_SOURCE_URL",
    ]);
  });
});

describe("parseEnvFile", () => {
  it("reads keys and values, drops quotes, skips comments and blanks", () => {
    expect(parseEnvFile("# note\n\nA=1\nB=\"two words\"\nC='x (y, z)'\n  D = spaced  \n")).toEqual({
      A: "1",
      B: "two words",
      C: "x (y, z)",
      D: "spaced",
    });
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
