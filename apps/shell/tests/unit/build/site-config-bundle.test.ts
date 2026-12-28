// @vitest-environment node
/**
 * While the source is private its address must not reach the browser at all,
 * not merely go unlinked: the build may still have `VITE_SOURCE_URL` set.
 * Builds the site's config module the way the production build does and
 * reads what would ship.
 */

import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";

/** The slice of Vite's `build` this test calls. */
type Build = (
  config: Record<string, unknown>,
) => Promise<{ output: { type: string; code?: string }[] }[]>;

/** Vite as the app's build runs it: the copy vinxi depends on, which is not a
 *  direct dependency of this package. */
async function viteBuild(): Promise<Build> {
  const vinxi = await realpath(resolve(__dirname, "../../../node_modules/vinxi/package.json"));
  const vite = createRequire(vinxi).resolve("vite");
  return ((await import(vite)) as { build: Build }).build;
}

const SOURCE = "https://example.com/private-source-repo";
const CONTACT = "mailto:privacy@example.com";

let envDir: string | null = null;
afterEach(async () => {
  if (envDir) await rm(envDir, { recursive: true, force: true });
  envDir = null;
});

it("leaves the source address out of the bundle while the source is private", async () => {
  envDir = await mkdtemp(join(tmpdir(), "site-config-"));
  await writeFile(join(envDir, ".env"), `VITE_SOURCE_URL=${SOURCE}\nVITE_CONTACT=${CONTACT}\n`);
  const build = await viteBuild();
  const out = await build({
    configFile: false,
    logLevel: "silent",
    envDir,
    mode: "production",
    // The build as it is while the source is private.
    plugins: [
      {
        name: "source-private",
        transform: (code: string, id: string) =>
          id.endsWith("/site/source.ts")
            ? code.replace("SOURCE_PUBLIC = true", "SOURCE_PUBLIC = false")
            : undefined,
      },
    ],
    build: {
      write: false,
      minify: true,
      lib: {
        entry: resolve(__dirname, "../../../src/lib/site/config.ts"),
        formats: ["es"],
        fileName: "config",
      },
    },
  });
  const code = out
    .flatMap((o) => o.output)
    .map((chunk) => (chunk.type === "chunk" ? (chunk.code ?? "") : ""))
    .join("\n");
  // The settings that are read still ship, so the build did see the file.
  expect(code).toContain(CONTACT);
  expect(code).not.toContain(SOURCE);
  expect(code).not.toContain("VITE_SOURCE_URL");
  expect(code).not.toContain("superstow/superstow");
});
