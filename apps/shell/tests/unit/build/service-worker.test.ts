/**
 * The service worker is stamped with its build, so a deploy installs a new
 * worker (and clears the old cache), and a rebuild with nothing new does not.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUILD_ID_PLACEHOLDER,
  buildIdFor,
  stampServiceWorker,
  stampWorker,
} from "../../../build/service-worker";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("buildIdFor", () => {
  it("is the same for the same output, in any order", () => {
    const a = { path: "index.html", bytes: bytes("<html>") };
    const b = { path: "_build/assets/client-1.css", bytes: bytes("body{}") };
    expect(buildIdFor([a, b])).toBe(buildIdFor([b, a]));
  });

  it("changes when a file's contents or name change", () => {
    const base = buildIdFor([{ path: "a.css", bytes: bytes("x") }]);
    expect(buildIdFor([{ path: "a.css", bytes: bytes("y") }])).not.toBe(base);
    expect(buildIdFor([{ path: "b.css", bytes: bytes("x") }])).not.toBe(base);
  });

  it("does not let a path run into its contents", () => {
    expect(buildIdFor([{ path: "ab", bytes: bytes("c") }])).not.toBe(
      buildIdFor([{ path: "a", bytes: bytes("bc") }]),
    );
  });
});

describe("stampWorker", () => {
  it("fills in the id", () => {
    expect(stampWorker(`const CACHE = "shell-${BUILD_ID_PLACEHOLDER}";`, "abc")).toBe(
      'const CACHE = "shell-abc";',
    );
  });

  it("refuses a worker with nothing to stamp", () => {
    expect(() => stampWorker('const CACHE = "shell-v1";', "abc")).toThrow(/no __SUPERSTOW/);
  });

  it("the shipped worker has the placeholder", async () => {
    const source = await readFile(join(__dirname, "../../../public/sw.js"), "utf8");
    expect(() => stampWorker(source, "abc")).not.toThrow();
  });
});

describe("stampServiceWorker", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function output(css: string) {
    dir = await mkdtemp(join(tmpdir(), "sw-stamp-"));
    await mkdir(join(dir, "_build/assets"), { recursive: true });
    await writeFile(join(dir, "_build/assets/client.css"), css);
    await writeFile(join(dir, "index.html"), "<html>");
    await writeFile(join(dir, "sw.js"), `const CACHE = "shell-${BUILD_ID_PLACEHOLDER}";`);
    // What the build's compression step leaves behind.
    await writeFile(join(dir, "sw.js.gz"), "unstamped");
    await writeFile(join(dir, "sw.js.br"), "unstamped");
    const id = await stampServiceWorker(dir);
    const worker = await readFile(join(dir, "sw.js"), "utf8");
    const leftovers = await readdir(dir);
    await rm(dir, { recursive: true, force: true });
    dir = "";
    return { id, worker, leftovers };
  }

  it("writes the id into sw.js, and a changed asset gives a new one", async () => {
    const first = await output("body{}");
    expect(first.worker).toBe(`const CACHE = "shell-${first.id}";`);
    // No unstamped compressed copy is left for the server to prefer.
    expect(first.leftovers).not.toContain("sw.js.gz");
    expect(first.leftovers).not.toContain("sw.js.br");
    expect((await output("body{}")).id).toBe(first.id);
    expect((await output("body{color:red}")).id).not.toBe(first.id);
  });
});
