#!/usr/bin/env node
// Assemble the npm packages for a bridge release from prebuilt binaries.
//
//   node scripts/bridge-npm-pack.mjs <version> <binaries-dir> <out-dir>
//
// <binaries-dir> holds one binary per platform, named
// superstow-bridge-<os>-<cpu>[.exe] (as the release workflow uploads them).
// Writes <out-dir>/bridge (the launcher) and <out-dir>/bridge-<os>-<cpu> for
// each binary found, every one at <version>. Each package carries LICENSE and
// THIRD-PARTY-NOTICES.txt, the notices of what its own binary is built from
// (this needs cargo). Publishing is a separate step.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { cratePackages, noticesText, publicRepository } from "./third-party-notices.mjs";

const [version, binDir, outDir] = process.argv.slice(2);
if (!version || !binDir || !outDir || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  console.error("usage: bridge-npm-pack.mjs <semver> <binaries-dir> <out-dir>");
  process.exit(2);
}

const root = resolve(import.meta.dirname, "..");
const cargo = readFileSync(join(root, "crates/superstow-bridge/Cargo.toml"), "utf8");
const crateVersion = cargo.match(/^version = "([^"]+)"/m)?.[1];
if (crateVersion !== version) {
  console.error(`version ${version} does not match the crate's ${crateVersion}`);
  process.exit(2);
}

const PLATFORMS = [
  { os: "linux", cpu: "x64", target: "x86_64-unknown-linux-gnu" },
  { os: "linux", cpu: "arm64", target: "aarch64-unknown-linux-gnu" },
  { os: "darwin", cpu: "arm64", target: "aarch64-apple-darwin" },
  { os: "win32", cpu: "x64", target: "x86_64-pc-windows-msvc" },
];

const NOTICES = "THIRD-PARTY-NOTICES.txt";
const sourceUrl = publicRepository(root);

/** Puts LICENSE and the notices for `packages` in the npm package at `dir`. */
function addLicences(dir, name, packages) {
  copyFileSync(join(root, "LICENSE"), join(dir, "LICENSE"));
  const title = `${name} ${version}`;
  // GitHub Actions says which commit it is building.
  const commit = process.env.GITHUB_SHA;
  const notices = noticesText({ title, commit, sourceUrl, packages, licence: "beside" });
  writeFileSync(join(dir, NOTICES), notices);
}

const optional = {};
for (const { os, cpu, target: triple } of PLATFORMS) {
  const exe = os === "win32" ? ".exe" : "";
  const source = join(binDir, `superstow-bridge-${os}-${cpu}${exe}`);
  if (!existsSync(source)) {
    console.warn(`skipping ${os}-${cpu}: no binary at ${source}`);
    continue;
  }
  const name = `@superstow/bridge-${os}-${cpu}`;
  const dir = join(outDir, `bridge-${os}-${cpu}`);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `superstow-bridge${exe}`);
  copyFileSync(source, target);
  chmodSync(target, 0o755);
  addLicences(dir, name, cratePackages(root, "superstow-bridge", triple));
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name,
        version,
        description: `The superstow-bridge binary for ${os} ${cpu}.`,
        license: "AGPL-3.0-or-later",
        repository: { type: "git", url: "https://github.com/superstow/superstow" },
        os: [os],
        cpu: [cpu],
        files: [`superstow-bridge${exe}`, "LICENSE", NOTICES],
      },
      null,
      2,
    )}\n`,
  );
  optional[name] = version;
}

if (Object.keys(optional).length === 0) {
  console.error("no binaries found; nothing to package");
  process.exit(1);
}

const launcherSrc = join(root, "crates/superstow-bridge/npm");
const launcher = join(outDir, "bridge");
mkdirSync(join(launcher, "bin"), { recursive: true });
copyFileSync(
  join(launcherSrc, "bin/superstow-bridge.js"),
  join(launcher, "bin/superstow-bridge.js"),
);
chmodSync(join(launcher, "bin/superstow-bridge.js"), 0o755);
// Its set-up lines pin an exact version: this one, whatever the source says.
const readme = readFileSync(join(launcherSrc, "README.md"), "utf8");
writeFileSync(
  join(launcher, "README.md"),
  readme.replaceAll(/@superstow\/bridge@\d+\.\d+\.\d+(-[\w.]+)?/g, `@superstow/bridge@${version}`),
);
// Only our own script: each binary comes in its own package, with its notices.
addLicences(launcher, "@superstow/bridge", []);
const manifest = JSON.parse(readFileSync(join(launcherSrc, "package.json"), "utf8"));
manifest.version = version;
manifest.optionalDependencies = optional;
writeFileSync(join(launcher, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`packaged @superstow/bridge ${version} with ${Object.keys(optional).length} platforms`);
