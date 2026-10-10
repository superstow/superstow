#!/usr/bin/env node
// Assemble the npm packages for a bridge release from prebuilt binaries.
//
//   node scripts/bridge-npm-pack.mjs <version> <binaries-dir> <out-dir>
//
// <binaries-dir> holds one binary per platform, named
// remstow-bridge-<os>-<cpu>[.exe] (as the release workflow uploads them).
// Writes <out-dir>/bridge (the launcher) and <out-dir>/bridge-<os>-<cpu> for
// each binary found, every one at <version>. Publishing is a separate step.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

const [version, binDir, outDir] = process.argv.slice(2);
if (!version || !binDir || !outDir || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  console.error("usage: bridge-npm-pack.mjs <semver> <binaries-dir> <out-dir>");
  process.exit(2);
}

const root = resolve(import.meta.dirname, "..");
const cargo = readFileSync(join(root, "crates/remstow-bridge/Cargo.toml"), "utf8");
const crateVersion = cargo.match(/^version = "([^"]+)"/m)?.[1];
if (crateVersion !== version) {
  console.error(`version ${version} does not match the crate's ${crateVersion}`);
  process.exit(2);
}

const PLATFORMS = [
  { os: "linux", cpu: "x64" },
  { os: "linux", cpu: "arm64" },
  { os: "darwin", cpu: "x64" },
  { os: "darwin", cpu: "arm64" },
  { os: "win32", cpu: "x64" },
];

const optional = {};
for (const { os, cpu } of PLATFORMS) {
  const exe = os === "win32" ? ".exe" : "";
  const source = join(binDir, `remstow-bridge-${os}-${cpu}${exe}`);
  if (!existsSync(source)) {
    console.warn(`skipping ${os}-${cpu}: no binary at ${source}`);
    continue;
  }
  const name = `@remstow/bridge-${os}-${cpu}`;
  const dir = join(outDir, `bridge-${os}-${cpu}`);
  mkdirSync(dir, { recursive: true });
  const target = join(dir, `remstow-bridge${exe}`);
  copyFileSync(source, target);
  chmodSync(target, 0o755);
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(
      {
        name,
        version,
        description: `The remstow-bridge binary for ${os} ${cpu}.`,
        license: "AGPL-3.0-or-later",
        repository: { type: "git", url: "https://github.com/dparksy/remstow" },
        os: [os],
        cpu: [cpu],
        files: [`remstow-bridge${exe}`],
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

const launcherSrc = join(root, "crates/remstow-bridge/npm");
const launcher = join(outDir, "bridge");
mkdirSync(join(launcher, "bin"), { recursive: true });
copyFileSync(join(launcherSrc, "bin/remstow-bridge.js"), join(launcher, "bin/remstow-bridge.js"));
chmodSync(join(launcher, "bin/remstow-bridge.js"), 0o755);
copyFileSync(join(launcherSrc, "README.md"), join(launcher, "README.md"));
const manifest = JSON.parse(readFileSync(join(launcherSrc, "package.json"), "utf8"));
manifest.version = version;
manifest.optionalDependencies = optional;
writeFileSync(join(launcher, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`packaged @remstow/bridge ${version} with ${Object.keys(optional).length} platforms`);
