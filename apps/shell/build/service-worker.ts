import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/**
 * Stamping the service worker with the build it belongs to.
 *
 * `public/sw.js` names its cache after a placeholder. A browser installs a
 * new worker only when `sw.js` itself changes, so without a stamp no deploy
 * would ever reach an installed worker: the "new version" prompt would never
 * fire and the cache would keep every old build's files. The stamp is a hash
 * of what the build serves, so it changes exactly when the output does, and
 * a rebuild with nothing new keeps the worker it has.
 */

export const BUILD_ID_PLACEHOLDER = "__SUPERSTOW_BUILD_ID__";
const WORKER = "sw.js";

/** A short id for a build's static output, given each file's path (relative,
 *  forward slashes) and contents. Order-independent. */
export function buildIdFor(files: ReadonlyArray<{ path: string; bytes: Uint8Array }>): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(file.path);
    hash.update("\0");
    hash.update(file.bytes);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

/** The worker's source with its build id filled in. Throws if the source has
 *  no placeholder, so a worker that would never update cannot ship quietly. */
export function stampWorker(source: string, id: string): string {
  if (!source.includes(BUILD_ID_PLACEHOLDER)) {
    throw new Error(`${WORKER} has no ${BUILD_ID_PLACEHOLDER} to stamp`);
  }
  return source.replaceAll(BUILD_ID_PLACEHOLDER, id);
}

async function listFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

/** Stamp `<publicDir>/sw.js` with a hash of everything else in `publicDir`.
 *  Run once the output is complete (after prerendering). Returns the id. */
export async function stampServiceWorker(publicDir: string): Promise<string> {
  const workerPath = join(publicDir, WORKER);
  // The build has already written gzip and brotli copies of the unstamped
  // worker, and the server prefers those. It is small enough to send as is.
  const stale = [`${workerPath}.gz`, `${workerPath}.br`];
  await Promise.all(stale.map((path) => rm(path, { force: true })));
  const files = await Promise.all(
    (await listFiles(publicDir))
      .filter((path) => path !== workerPath)
      .map(async (path) => ({
        path: relative(publicDir, path).split(sep).join("/"),
        bytes: await readFile(path),
      })),
  );
  const id = buildIdFor(files);
  await writeFile(workerPath, stampWorker(await readFile(workerPath, "utf8"), id));
  return id;
}
