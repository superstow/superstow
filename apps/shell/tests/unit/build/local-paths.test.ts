/**
 * A production build must not publish the build machine's folder layout: the
 * route manifest names each route's file, and that file used to be the
 * absolute path of the checkout, home folder and user name included.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findLocalPaths,
  refuseLocalPaths,
  relativeRouteFiles,
  relativiseRouteFiles,
} from "../../../build/local-paths";

const ROOT = "/srv/builder/code/app/apps/shell";

describe("relativiseRouteFiles", () => {
  it("makes each route's file relative to the app", () => {
    const code = `export default [{"path":"/(app)/settings","filePath":"${ROOT}/src/routes/(app)/settings.tsx"},{"path":"/signin","filePath":"${ROOT}/src/routes/signin.tsx"}]`;
    const out = relativiseRouteFiles(code, ROOT);
    expect(out).not.toContain(ROOT);
    expect(out).toContain('"filePath":"src/routes/(app)/settings.tsx"');
    expect(out).toContain('"filePath":"src/routes/signin.tsx"');
  });

  it("leaves the rest of the module alone", () => {
    const code = `import a from '${ROOT}/src/x.tsx?pick=default'; export default [{"src":"src/x.tsx"}]`;
    expect(relativiseRouteFiles(code, ROOT)).toBe(code);
  });
});

describe("relativeRouteFiles", () => {
  const code = `export default [{"filePath":"${ROOT}/src/routes/a.tsx"}]`;

  function transformed(target: string, id: string) {
    const plugin = relativeRouteFiles();
    plugin.configResolved({ root: ROOT, router: { target } });
    return plugin.transform(code, id);
  }

  it("rewrites the routes module in the browser bundle", () => {
    expect(transformed("browser", "vinxi/routes")?.code).toBe(
      'export default [{"filePath":"src/routes/a.tsx"}]',
    );
  });

  it("leaves other modules and other targets alone", () => {
    expect(transformed("browser", `${ROOT}/src/routes/a.tsx`)).toBeUndefined();
    expect(transformed("server", "vinxi/routes")).toBeUndefined();
  });
});

describe("findLocalPaths", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function output(files: Record<string, string>): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), "local-paths-"));
    for (const [path, body] of Object.entries(files)) {
      await mkdir(join(dir, path, ".."), { recursive: true });
      await writeFile(join(dir, path), body);
    }
    return dir;
  }

  it("names every file that holds a local path", async () => {
    const publicDir = await output({
      "index.html": "<html></html>",
      "_build/assets/client-1.js": `const r=[{filePath:"/srv/builder/code/app/apps/shell/src/routes/a.tsx"}]`,
      "_build/assets/other.js": "const ok = 1;",
    });
    expect(await findLocalPaths(publicDir, ["/srv/builder"])).toEqual([
      "_build/assets/client-1.js",
    ]);
  });

  it("finds nothing in a clean build", async () => {
    const publicDir = await output({
      "index.html": "<html></html>",
      "a.js": 'filePath:"src/a.tsx"',
    });
    expect(await findLocalPaths(publicDir, ["/srv/builder"])).toEqual([]);
  });

  it("matches a folder, not a longer name that starts the same", async () => {
    const publicDir = await output({ "a.js": '"/srv/builderx/x"' });
    expect(await findLocalPaths(publicDir, ["/srv/builder"])).toEqual([]);
  });

  it("ignores a root folder, which would match every path", async () => {
    const publicDir = await output({ "a.js": '"/x/y"' });
    expect(await findLocalPaths(publicDir, ["/", ""])).toEqual([]);
  });
});

describe("refuseLocalPaths", () => {
  let dir = "";
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("names the rebuild when the crypto wasm holds a local path", async () => {
    dir = await mkdtemp(join(tmpdir(), "local-paths-"));
    await writeFile(join(dir, "superstow_crypto_bg-1.wasm"), "/srv/builder/.cargo/registry/x.rs");
    await expect(refuseLocalPaths(dir, ["/srv/builder"])).rejects.toThrow(
      /superstow_crypto_bg-1\.wasm.*just build-crypto-wasm/s,
    );
  });

  it("passes a clean build", async () => {
    dir = await mkdtemp(join(tmpdir(), "local-paths-"));
    await writeFile(join(dir, "a.js"), "const ok = 1;");
    await expect(refuseLocalPaths(dir, ["/srv/builder"])).resolves.toBeUndefined();
  });
});
