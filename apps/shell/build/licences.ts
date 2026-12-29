import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  cratePackages,
  licenceAsTheSiteSays,
  noticesText,
  type Package,
  packageWithLicence,
} from "../../../scripts/third-party-notices.mjs";
import { SOURCE_PUBLIC, sourceAddress } from "../src/lib/site/source";

/**
 * The web app's `/licenses.txt`: the notices of every third-party package a
 * visitor's browser is sent, and Superstow's own licence once its source is
 * public. The packages are the
 * ones the bundler really used, not the ones package.json lists, plus the
 * crates compiled into the crypto wasm and the iconoir icons, which reach the
 * page as CSS and as paths copied into `AccessIcon.tsx`.
 *
 * Texts a package does not ship itself are kept in `licences/`.
 */

/** Modules the build tools make up, by id prefix, and the package whose code
 *  each holds. */
const GENERATED_BY: ReadonlyArray<readonly [prefix: string, name: string]> = [
  ["vite/", "vite"],
  ["/__vite-plugin-wasm-helper", "vite-plugin-wasm"],
  ["vinxi/", "vinxi"],
  ["virtual:$vinxi/", "vinxi"],
];

const PACKAGE_DIR = /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/;

/** The folder of every third-party package among `ids` (module ids, or asset
 *  sources relative to `appDir`). Throws on one it cannot place, so nothing
 *  ships unattributed. */
export function bundledPackageDirs(ids: Iterable<string>, appDir: string): Set<string> {
  const ours = `${resolve(appDir, "../..")}/`;
  const dirs = new Set<string>();
  for (const raw of ids) {
    const id = raw.replace(/^\0/, "").replace(/\?.*$/, "");
    const generator = GENERATED_BY.find(([prefix]) => id.startsWith(prefix))?.[1];
    if (generator) {
      dirs.add(join(appDir, "node_modules", generator));
      continue;
    }
    const path = id.startsWith(".") ? resolve(appDir, id) : id;
    const dir = PACKAGE_DIR.exec(path)?.[0];
    if (dir) dirs.add(dir);
    else if (!path.startsWith(ours) && !/^(?:src|public)\//.test(path)) {
      throw new Error(
        `${JSON.stringify(raw)} is in the web bundle, but whose code it is is unknown. Name its package in build/licences.ts.`,
      );
    }
  }
  return dirs;
}

type Output = Readonly<Record<string, { readonly originalFileNames?: readonly string[] }>>;

/** Where the plugin leaves the folders it found, in the app folder. Each
 *  router is built in a process of its own, so memory cannot carry them. */
const FOUND = ".vinxi/bundled-packages.json";

/** A Vite plugin noting which packages go into the browser bundle, for
 *  `writeLicences`. */
export function noteBundledPackages() {
  let appDir = "";
  let browser = false;
  return {
    name: "superstow:note-bundled-packages",
    configResolved(config: { root: string; router?: { target?: string } }) {
      appDir = config.root;
      browser = config.router?.target === "browser";
    },
    generateBundle(
      this: { getModuleIds(): IterableIterator<string> },
      _options: unknown,
      output: Output,
    ) {
      if (!browser) return;
      // Fonts come in through CSS, so they are assets and not modules.
      const assets = Object.values(output).flatMap((file) => file.originalFileNames ?? []);
      const dirs = bundledPackageDirs([...this.getModuleIds(), ...assets], appDir);
      writeFileSync(join(appDir, FOUND), JSON.stringify([...dirs]));
    },
  };
}

/** Write `<publicDir>/licenses.txt` for the bundle just built from `appDir`.
 *  It does not name the commit: the service worker's id hashes this file, so
 *  that would prompt every open app to reload on a release that changed
 *  nothing in it. `/api/v1/health` reports the commit. */
export function writeLicences(
  publicDir: string,
  appDir: string,
  env: Readonly<Record<string, string | undefined>>,
) {
  const found = join(appDir, FOUND);
  const dirs = JSON.parse(readFileSync(found, "utf8")) as string[];
  // So that a later build cannot take this list for its own.
  rmSync(found);

  const root = resolve(appDir, "../..");
  const kept = join(appDir, "licences");
  const bundled = dirs.map((dir) => {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Package;
    return packageWithLicence(manifest, dir, kept);
  });
  const icons = JSON.parse(
    readFileSync(join(appDir, "node_modules/@iconify-json/iconoir/info.json"), "utf8"),
  ) as { version: string; license: { spdx: string } };
  const iconoir = { name: "iconoir", version: icons.version, license: icons.license.spdx };

  writeFileSync(
    join(publicDir, "licenses.txt"),
    noticesText({
      title: "Superstow web app",
      sourceUrl: SOURCE_PUBLIC ? sourceAddress(env.VITE_SOURCE_URL) : null,
      packages: [
        ...bundled,
        packageWithLicence(iconoir, kept, kept),
        ...cratePackages(root, "superstow-crypto-wasm", "wasm32-unknown-unknown"),
      ],
      licence: licenceAsTheSiteSays(root),
    }),
  );
}
