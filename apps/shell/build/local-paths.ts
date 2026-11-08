import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/**
 * Keeping the build machine's folders out of the published app.
 *
 * The route manifest the router generates (`vinxi/routes`) names each route's
 * source file by its absolute path, so a build would publish the checkout's
 * location, home folder and user name to every visitor. Nothing in the browser
 * reads that name; it is only a label. The plugin makes it relative to the
 * app, and the check refuses a build whose static output still holds a local
 * path from anywhere else.
 */

const ROUTES_MODULE = "vinxi/routes";

/** The routes module with every route's file named relative to `root` (the
 *  app folder). The module is the router's JSON, so the key is quoted. */
export function relativiseRouteFiles(code: string, root: string): string {
  const absolute = `"filePath":${JSON.stringify(`${root}/`).slice(0, -1)}`;
  return code.replaceAll(absolute, '"filePath":"');
}

/** A Vite plugin applying `relativiseRouteFiles` to the browser bundle. */
export function relativeRouteFiles() {
  let root = "";
  let browser = false;
  return {
    name: "superstow:relative-route-files",
    configResolved(config: { root: string; router?: { target?: string } }) {
      root = config.root;
      browser = config.router?.target === "browser";
    },
    transform(code: string, id: string) {
      if (!browser || id !== ROUTES_MODULE) return undefined;
      return { code: relativiseRouteFiles(code, root), map: null };
    },
  };
}

/** Every file under `publicDir` (relative, forward slashes) holding one of
 *  `folders` as a path prefix. A folder of "/" or "" is skipped: it would
 *  match any path at all. */
export async function findLocalPaths(
  publicDir: string,
  folders: readonly string[],
): Promise<string[]> {
  const needles = folders
    .map((folder) => folder.replace(/\/+$/, ""))
    .filter((folder) => folder.length > 0)
    .map((folder) => Buffer.from(`${folder}/`));
  if (needles.length === 0) return [];
  const entries = await readdir(publicDir, { recursive: true, withFileTypes: true });
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const bytes = await readFile(path);
    if (needles.some((needle) => bytes.includes(needle))) {
      found.push(relative(publicDir, path).split(sep).join("/"));
    }
  }
  return found.sort();
}

/** Throws, naming the files, if the static output holds any of `folders`. */
export async function refuseLocalPaths(publicDir: string, folders: readonly string[]) {
  const found = await findLocalPaths(publicDir, folders);
  if (found.length > 0) {
    // A crypto wasm built before the build remapped the home folder still
    // names it; rebuilding is the fix.
    const remedy = found.some((file) => file.endsWith(".wasm"))
      ? " A .wasm built before the remap needs rebuilding: run `just build-crypto-wasm`."
      : "";
    throw new Error(
      `The build output holds a local folder path, which would publish the build machine's layout: ${found.join(", ")}.${remedy}`,
    );
  }
}
