/**
 * Every address the app has is a file in the build, so the web server can
 * answer it with a 200 and any other address with a 404.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { outputFiles } from "../../../build/output-files";
import { writeRoutePages } from "../../../build/route-pages";

// Named as the router names them: groups in brackets, `:` and `*` for the
// parts of an address that vary.
const ROUTES = [
  { path: "/(site)", page: null },
  { path: "/(site)/", page: "index.html" },
  { path: "/(site)/pricing", page: "pricing/index.html" },
  { path: "/signin", page: "signin/index.html" },
  { path: "/(app)/reviewing/", page: "reviewing/index.html" },
  { path: "/(app)/reviewing/history", page: "reviewing/history/index.html" },
  { path: "/(app)/notes/:id", page: null },
  { path: "/(site)/*404", page: null },
];

let dir = "";
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "route-pages-"));
  await writeFile(join(dir, "index.html"), "<html>the app</html>");
  await writeRoutePages(dir, ROUTES);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

it.each(ROUTES.filter((route) => route.page))("$path is served by $page", async ({ page }) => {
  expect(await readFile(join(dir, page as string), "utf8")).toBe("<html>the app</html>");
});

it("writes no page for a layout or an address that varies", async () => {
  const written = (await outputFiles(dir)).map((file) => file.path).sort();
  expect(written).toEqual(ROUTES.flatMap((route) => route.page ?? []).sort());
});
