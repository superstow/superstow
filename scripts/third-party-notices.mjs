#!/usr/bin/env node
// Third-party notices: the licence texts of everything inside a binary or
// bundle we hand out, in one plain text file that ships beside it.
//
//   node scripts/third-party-notices.mjs <crate> <target> <out-file> [commit]
//
// writes the file for a Rust binary. The web build (apps/shell/build/
// licences.ts) and the npm packaging (bridge-npm-pack.mjs) use the functions.
//
// Same inputs, same bytes: packages are sorted, and no date or local path is
// written. A package with no licence text stops the build. Its text then goes
// in a licences/ folder by hand, as <package name>.txt, taken from upstream.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @typedef {{ name: string, version: string, license: string, texts: readonly string[] }} Package
 */

/** Files that state a licence, by name. Source files are not (license.rs). */
const LICENCE_FILE = /^(?:(?:un)?licen[cs]es?|copying|copyright|notice)(?:[-_.].*)?$/i;
/** A folder holding nothing else, as in `LICENSES/MIT.txt`. */
const LICENCE_FOLDER = /^licen[cs]es$/i;
const SOURCE_FILE = /\.(?:rs|[cm]?[jt]sx?|json|c|h|html)$/i;

/** @type {(a: string, b: string) => number} Plain code-point order: the same on every machine. */
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @type {(text: string) => string} So that copies differing only in line endings are one text. */
const tidy = (text) =>
  text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/^\n+|\n+$/g, "");

/**
 * The text of each licence file anywhere in `dir`, code it vendors included.
 * @param {string} dir
 * @returns {string[]}
 */
function licenceTextsIn(dir) {
  /** @type {string[]} */
  const texts = [];
  /** @param {string} folder */
  const walk = (folder) => {
    const entries = readdirSync(folder, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => byText(a.name, b.name))) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(path);
      } else if (
        (LICENCE_FILE.test(entry.name) || LICENCE_FOLDER.test(basename(folder))) &&
        !SOURCE_FILE.test(entry.name)
      ) {
        const text = tidy(readFileSync(path, "utf8"));
        if (text) texts.push(text);
      }
    }
  };
  walk(dir);
  return texts;
}

/**
 * A package with its licence texts: the one kept by hand in `kept` when there
 * is one, else the licence files in the package's own folder.
 * @param {{ name: string, version: string, license?: string | null }} about
 * @param {string} dir
 * @param {string} kept
 * @returns {Package}
 */
export function packageWithLicence({ name, version, license }, dir, kept) {
  const keptFile = join(kept, `${name}.txt`);
  const texts = existsSync(keptFile) ? [tidy(readFileSync(keptFile, "utf8"))] : licenceTextsIn(dir);
  if (!texts.some(Boolean)) {
    throw new Error(`${name} ${version} has no licence text. Add upstream's as ${keptFile}`);
  }
  return { name, version, license: license || "see the text", texts };
}

/** Linked into binaries without being a crate. Texts in scripts/licences/. */
const RUST_STD = { name: "rust-std", version: "", license: "MIT OR Apache-2.0" };
const MUSL_BUILD = [
  { name: "musl", version: "", license: "MIT" },
  { name: "zig", version: "", license: "MIT" },
  { name: "libunwind", version: "", license: "Apache-2.0 WITH LLVM-exception" },
];

/**
 * Every third-party crate compiled into `crate` for `target`, plus the Rust
 * standard library and, for musl, the C library zig links. Build scripts and
 * proc macros run on the build machine and are not in the binary.
 * @param {string} root the checkout
 * @param {string} crate
 * @param {string} target
 * @returns {Package[]}
 */
export function cratePackages(root, crate, target) {
  /** @param {string[]} args */
  const cargo = (args) =>
    execFileSync("cargo", args, { cwd: root, encoding: "utf8", maxBuffer: 2 ** 28 });
  // `tree` knows which crates this one binary uses, with its own features;
  // `metadata` covers the whole workspace but knows where each crate is.
  const linked = new Set(
    cargo([
      "tree",
      "--locked",
      ...["--package", crate, "--target", target],
      ...["--edges", "normal,no-proc-macro", "--prefix", "none", "--no-dedupe"],
      ...["--format", "{p}"],
    ])
      .split("\n")
      .filter(Boolean)
      // "<name> v<version>", then a folder for a crate of this workspace.
      .map((line) => line.split(" ", 2).join(" ")),
  );
  const metadata = cargo([
    "metadata",
    "--locked",
    ...["--format-version", "1", "--filter-platform", target],
  ]);
  const kept = join(root, "scripts/licences");
  /** @type {Package[]} */
  const packages = [];
  for (const found of JSON.parse(metadata).packages) {
    if (!linked.delete(`${found.name} v${found.version}`)) continue;
    if (found.source === null) continue; // ours
    packages.push(packageWithLicence(found, dirname(found.manifest_path), kept));
  }
  if (linked.size > 0) {
    throw new Error(`cargo metadata does not know ${[...linked].join(", ")}`);
  }
  for (const extra of [RUST_STD, ...(target.endsWith("-musl") ? MUSL_BUILD : [])]) {
    packages.push(packageWithLicence(extra, kept, kept));
  }
  return packages;
}

/**
 * Whether the source is published yet: the site's own switch.
 * @param {string} root
 */
function sourceIsPublic(root) {
  const flag = readFileSync(join(root, "apps/shell/src/lib/site/source.ts"), "utf8").match(
    /^export const SOURCE_PUBLIC = (true|false);$/m,
  )?.[1];
  if (!flag) throw new Error("cannot read SOURCE_PUBLIC from src/lib/site/source.ts");
  return flag === "true";
}

/**
 * The repository's address once the source is public, else null: until then
 * it would be a dead link.
 * @param {string} root
 * @returns {string | null}
 */
export function publicRepository(root) {
  const url = readFileSync(join(root, "Cargo.toml"), "utf8").match(/^repository = "(.+)"$/m)?.[1];
  if (!url) throw new Error("cannot read the workspace's repository from Cargo.toml");
  return sourceIsPublic(root) ? url : null;
}

/**
 * Where a notices file says Superstow's own licence is: in the LICENSE file
 * beside it, in its own text, or nowhere, as the source is not published yet.
 * @typedef {"beside" | "unpublished" | { text: string }} OwnLicence
 */

/**
 * For the web app and the server, which claim the licence only once the site
 * does. (The bridge packages are handed out under the AGPL already.)
 * @param {string} root
 * @returns {OwnLicence}
 */
export function licenceAsTheSiteSays(root) {
  return sourceIsPublic(root)
    ? { text: readFileSync(join(root, "LICENSE"), "utf8") }
    : "unpublished";
}

/** @type {(licence: OwnLicence) => string} Until the source is out, the Terms page's words. */
const licenceLine = (licence) =>
  licence === "unpublished"
    ? "Superstow's source will be published under the AGPL soon."
    : `Superstow is free software under the GNU Affero General Public License,
version 3 or later. ${licence === "beside" ? "The full text is in the LICENSE file beside this one." : "The full text is at the end of this file."}`;

const RULE = "=".repeat(78);

/**
 * The notices file: each licence text once, under the packages that carry it.
 * @param {{
 *   title: string,
 *   commit?: string | null,
 *   sourceUrl?: string | null,
 *   packages: readonly Package[],
 *   licence: OwnLicence,
 * }} about
 * @returns {string}
 */
export function noticesText({ title, commit, sourceUrl, packages, licence }) {
  /** @type {Map<string, Set<string>>} */
  const namesByText = new Map();
  for (const { name, version, license, texts } of packages) {
    for (const text of texts) {
      const names = namesByText.get(text) ?? new Set();
      names.add(`${[name, version].filter(Boolean).join(" ")} (${license})`);
      namesByText.set(text, names);
    }
  }
  const sections = [...namesByText]
    .map(([text, names]) => ({ heading: [...names].sort(byText).join("\n"), text }))
    .sort((a, b) => byText(a.heading, b.heading) || byText(a.text, b.text));

  const intro = [
    title,
    ...(commit ? [`Built from commit ${commit}`] : []),
    ...(sourceUrl ? [`Source: ${sourceUrl}`] : []),
    "",
    licenceLine(licence),
    "",
    sections.length > 0
      ? "It includes the third-party software listed below, each under its own licence."
      : "This package includes no third-party software.",
  ].join("\n");
  const parts = sections.map(({ heading, text }) => `${heading}\n\n${text}`);
  if (typeof licence === "object") {
    parts.push(`Superstow (AGPL-3.0-or-later)\n\n${tidy(licence.text)}`);
  }
  return `${[intro, ...parts].join(`\n\n${RULE}\n`)}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [crate, target, out, commit] = process.argv.slice(2);
  if (!crate || !target || !out) {
    console.error("usage: third-party-notices.mjs <crate> <target> <out-file> [commit]");
    process.exit(2);
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const packages = cratePackages(root, crate, target);
  writeFileSync(
    out,
    noticesText({
      title: `${crate} for ${target}`,
      commit,
      sourceUrl: publicRepository(root),
      packages,
      licence: licenceAsTheSiteSays(root),
    }),
  );
  console.log(`${crate} ${target}: notices for ${packages.length} packages`);
}
