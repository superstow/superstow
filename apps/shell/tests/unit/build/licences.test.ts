/**
 * The licence notices we ship: everything bundled is named with its licence
 * text, and the build stops rather than leave something out.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { noticesText, packageWithLicence } from "../../../../../scripts/third-party-notices.mjs";
import { bundledPackageDirs } from "../../../build/licences";

const root = mkdtempSync(join(tmpdir(), "licences-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const kept = join(root, "kept");

function write(path: string, text: string) {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), text);
}

describe("a package's licence text", () => {
  write("plain/LICENSE-MIT", "MIT terms\r\n");
  write("plain/src/vendored/COPYING", "vendored terms\n");
  write("plain/src/license.rs", "fn license() {}");
  write("folder/LICENSES/ISC.txt", "ISC terms");
  write("bare/README.md", "no terms here");
  write("kept/bare-but-kept.txt", "terms kept by hand");

  it.each([
    ["plain", ["MIT terms", "vendored terms"]],
    ["folder", ["ISC terms"]],
    ["bare-but-kept", ["terms kept by hand"]],
  ])("is found for %s", (name, texts) => {
    const about = { name, version: "1.0.0", license: "MIT" };
    expect(packageWithLicence(about, join(root, name), kept).texts).toEqual(texts);
  });

  it("is required: a package without one stops the build", () => {
    expect(() =>
      packageWithLicence({ name: "bare", version: "1.0.0" }, join(root, "bare"), kept),
    ).toThrow(/bare 1\.0\.0 has no licence text/);
  });
});

describe("the notices file", () => {
  const a = { name: "a", version: "1.0.0", license: "MIT", texts: ["shared terms", "a's terms"] };
  const b = { name: "b", version: "2.0.0", license: "ISC", texts: ["shared terms"] };

  it("gives each text once under every package it covers, in an order of its own", () => {
    const text = noticesText({ title: "T", packages: [a, b], licence: "beside" });
    expect(text).toContain("a 1.0.0 (MIT)\nb 2.0.0 (ISC)\n\nshared terms");
    expect(text).toContain("a 1.0.0 (MIT)\n\na's terms");
    expect(text.split("shared terms")).toHaveLength(2);
    expect(noticesText({ title: "T", packages: [b, a], licence: "beside" })).toBe(text);
  });

  it.each([
    ["public", { text: "AGPL terms" }, true],
    ["not public yet", "unpublished" as const, false],
  ])("claims our own licence only as the site does: source %s", (_when, licence, claimed) => {
    const text = noticesText({ title: "T", packages: [a, b], licence });
    expect(text.includes("is free software under")).toBe(claimed);
    expect(text.includes("AGPL terms")).toBe(claimed);
    expect(text.includes("source will be published under the AGPL soon")).toBe(!claimed);
    expect(text).toContain("a's terms");
  });
});

describe("what the web bundle holds", () => {
  const app = "/repo/apps/shell";
  const dirs = (...ids: string[]) => [...bundledPackageDirs(ids, app)].sort();

  it.each([
    [
      "a module",
      "/repo/node_modules/.bun/a@1/node_modules/a/x.js?v=1",
      "/repo/node_modules/.bun/a@1/node_modules/a",
    ],
    [
      "a scoped package's font",
      "../../node_modules/@f/plex/files/x.woff2",
      "/repo/node_modules/@f/plex",
    ],
    ["a helper the build adds", "\0vite/preload-helper.js", "/repo/apps/shell/node_modules/vite"],
    ["the app's own code", "/repo/apps/shell/src/app.tsx", undefined],
  ])("%s", (_what, id, dir) => {
    expect(dirs(id)).toEqual(dir ? [dir] : []);
  });

  it("refuses a module it cannot place", () => {
    expect(() => dirs("\0mystery-helper")).toThrow(/mystery-helper/);
  });
});
