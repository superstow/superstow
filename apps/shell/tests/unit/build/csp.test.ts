/**
 * The page's Content-Security-Policy: the built page's own inline scripts are
 * allowed by hash and nothing else inline is, and the policy is in force
 * before the first script.
 */

import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inlineScriptHashes, policyFor, withPolicy, writePagePolicy } from "../../../build/csp";

const sha = (s: string) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;

const PAGE =
  '<!DOCTYPE html><html><head><meta charset="utf-8"><script>window.a=1;</script>' +
  '<script type="module" src="/_build/assets/client.js"></script></head>' +
  "<body><script>window.manifest = {}</script></body></html>";

describe("inlineScriptHashes", () => {
  it("hashes each inline script's exact text and skips external ones", () => {
    expect(inlineScriptHashes(PAGE)).toEqual([sha("window.a=1;"), sha("window.manifest = {}")]);
  });

  it("lists a repeated script once and ignores empty ones", () => {
    expect(inlineScriptHashes("<script>x</script><script>x</script><script> </script>")).toEqual([
      sha("x"),
    ]);
  });
});

describe("policyFor", () => {
  it("allows this origin, wasm and the given hashes, and nothing inline otherwise", () => {
    const policy = policyFor(["'sha256-abc'"]);
    expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval' 'sha256-abc'");
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-inline'/);
    expect(policy).not.toMatch(/script-src[^;]*'unsafe-eval'/);
    expect(policy).toContain("object-src 'none'");
    expect(policy).toContain("base-uri 'none'");
    expect(policy).toContain("connect-src 'self'");
  });

  it("adds a separate realtime origin to connect-src", () => {
    expect(policyFor([], "wss://rt.example")).toContain("connect-src 'self' wss://rt.example");
  });
});

describe("withPolicy", () => {
  it("puts the policy first in <head>, ahead of every script", () => {
    const out = withPolicy(PAGE, "default-src 'self'");
    const meta = out.indexOf('http-equiv="Content-Security-Policy"');
    expect(meta).toBeGreaterThan(out.indexOf("<head>"));
    expect(meta).toBeLessThan(out.indexOf("<meta charset"));
    expect(meta).toBeLessThan(out.indexOf("<script"));
    expect(out).toContain(`content="default-src 'self'"`);
  });

  it("refuses a page without a head, or one that already has a policy", () => {
    expect(() => withPolicy("<html><body></body></html>", "x")).toThrow(/no <head>/);
    const once = withPolicy(PAGE, "x");
    expect(() => withPolicy(once, "x")).toThrow(/already has/);
  });
});

describe("writePagePolicy", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("writes the policy into index.html and drops its stale compressed copies", async () => {
    dir = await mkdtemp(join(tmpdir(), "csp-"));
    await writeFile(join(dir, "index.html"), PAGE);
    await writeFile(join(dir, "index.html.gz"), "stale");
    await writeFile(join(dir, "index.html.br"), "stale");

    const policy = await writePagePolicy(dir);

    const html = await readFile(join(dir, "index.html"), "utf8");
    expect(html).toContain(sha("window.a=1;"));
    expect(html).toContain(sha("window.manifest = {}"));
    expect(policy).toContain(sha("window.a=1;"));
    expect((await readdir(dir)).sort()).toEqual(["index.html"]);
  });
});
