import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * A page for every address the app has.
 *
 * The app is one `index.html` that draws whichever page the address names, so
 * a web server that answers every address with it cannot say "not found" to a
 * search engine. With a copy at each fixed address, the server finds a real
 * file there and can answer 404 for the rest. Only addresses holding an id
 * (`/notes/<id>`) have no file; docs/developing.md tells the server about them.
 */

const PAGE = "index.html";

/** Copy `<publicDir>/index.html` to `<address>/index.html` for each of the
 *  router's `routes` with a fixed address. Run once the page is final. */
export async function writeRoutePages(
  publicDir: string,
  routes: ReadonlyArray<{ readonly path: string }>,
): Promise<void> {
  const addresses = routes
    // A group folder such as `(site)` is not part of the address.
    .map((route) => route.path.replace(/\/\([^)/]+\)/g, "").replace(/\/$/, ""))
    // The front page is there already; `:id` and `*rest` vary.
    .filter((address) => address !== "" && !/[:*]/.test(address));
  for (const address of new Set(addresses)) {
    await mkdir(join(publicDir, address), { recursive: true });
    await copyFile(join(publicDir, PAGE), join(publicDir, address, PAGE));
  }
}
