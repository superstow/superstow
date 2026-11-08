#!/usr/bin/env node
// Runs the prebuilt superstow-bridge binary for this platform, passing stdio
// straight through: an MCP client speaks to the binary, not to this script.
//
// The binary ships in one optional dependency per platform
// (@superstow/bridge-<os>-<cpu>); npm installs only the one that matches. This
// file holds no logic beyond finding it, so what runs is exactly the binary
// the release built from the tagged source.

const { spawn } = require("node:child_process");
const path = require("node:path");

const PLATFORMS = {
  "linux-x64": "@superstow/bridge-linux-x64",
  "linux-arm64": "@superstow/bridge-linux-arm64",
  "darwin-x64": "@superstow/bridge-darwin-x64",
  "darwin-arm64": "@superstow/bridge-darwin-arm64",
  "win32-x64": "@superstow/bridge-win32-x64",
};

const key = `${process.platform}-${process.arch}`;
const pkg = PLATFORMS[key];
if (!pkg) {
  process.stderr.write(
    `superstow-bridge has no prebuilt binary for ${key}. Build it from source: cargo build --release -p superstow-bridge\n`,
  );
  process.exit(1);
}

let binary;
try {
  const dir = path.dirname(require.resolve(`${pkg}/package.json`));
  binary = path.join(
    dir,
    process.platform === "win32" ? "superstow-bridge.exe" : "superstow-bridge",
  );
} catch {
  process.stderr.write(
    `superstow-bridge: the package ${pkg} is missing. Reinstall without --no-optional.\n`,
  );
  process.exit(1);
}

const child = spawn(binary, process.argv.slice(2), { stdio: "inherit" });
child.on("error", (err) => {
  process.stderr.write(`superstow-bridge: could not start ${binary}: ${err.message}\n`);
  process.exit(1);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
