#!/usr/bin/env bash
# The release build itself. Runs inside the release image
# (scripts/release-image/Containerfile), started by `just release-build`;
# not meant to be run by hand.
#
# The recipe streams the source in as a tar of HEAD, already unpacked at
# /build/src, with the operator settings beside it as release-settings.env.
# This script builds at those fixed paths, so every machine builds at the
# same place, and writes the finished release to stdout as a tar. Everything
# else it prints goes to stderr.
#
# Usage: release-build-inner.sh <commit> <image id>

set -euo pipefail
# Keep stdout for the tar of the release.
exec 3>&1 1>&2

commit="${1:?usage: release-build-inner.sh <commit> <image id>}"
image="${2:?usage: release-build-inner.sh <commit> <image id>}"
src=/build/src
out=/build/out
target=x86_64-unknown-linux-musl
export CARGO_TARGET_DIR=/build/target

cd "$src"
[ -f release-settings.env ] || { echo "No release-settings.env came with the source." >&2; exit 1; }
mv release-settings.env apps/shell/.env.local

# The image carries the tools; the source says which versions it expects.
want_bun="$(sed -n 's/.*"packageManager": *"bun@\([^"]*\)".*/\1/p' package.json)"
want_node="$(cat .node-version)"
if [ "$(bun --version)" != "$want_bun" ]; then
  echo "The release image has bun $(bun --version), package.json wants $want_bun: update scripts/release-image/Containerfile." >&2
  exit 1
fi
if [ "$(node --version)" != "v$want_node" ]; then
  echo "The release image has node $(node --version), .node-version wants $want_node: update scripts/release-image/Containerfile." >&2
  exit 1
fi

bun install --frozen-lockfile
scripts/build-crypto-wasm.sh
# Paths under the cargo and rustup homes are remapped out of the binary.
RUSTFLAGS="--remap-path-prefix=$CARGO_HOME=/cargo --remap-path-prefix=$RUSTUP_HOME=/rustup" \
  SUPERSTOW_BUILD_COMMIT="$commit" cargo zigbuild \
  --release --locked --target "$target" -p superstow-server
(cd apps/shell && SUPERSTOW_PUBLIC_SITE=1 bun run build)

rm -rf "$out"
mkdir -p "$out/web"
cp "$CARGO_TARGET_DIR/$target/release/superstow-server" "$out/superstow-server"
# -L: the brand icons are symlinks in the build output; the box refuses any.
cp -RL apps/shell/.output/public/. "$out/web/"
# The server's licence and notices. In web/, so that they are in the release
# archive, which is packed as BUILD-INFO, superstow-server and web/ only.
# The file names the commit, so it must come after the web build, which has
# stamped the service worker with a hash of everything in its output.
node scripts/third-party-notices.mjs superstow-server "$target" "$out/web/licenses-server.txt" "$commit"
if [ -n "$(find "$out" ! -type f ! -type d -print -quit)" ]; then
  echo "release holds something that is not a plain file:" >&2
  find "$out" ! -type f ! -type d >&2
  exit 1
fi
{
  echo "commit $commit"
  echo "build-dir $src"
  echo "image $image"
  echo "bun $(bun --version)"
  echo "node $(node --version)"
  rustc --version
  wasm-pack --version
  wasm-bindgen --version
  echo "zig $(zig version)"
  cargo-zigbuild --version
  echo "settings (apps/shell/.env.local):"
  grep -E '^(SUPERSTOW_PUBLIC_SITE|VITE_[A-Z_]+)=' apps/shell/.env.local | sed 's/^/  /'
} > "$out/BUILD-INFO"
(cd "$out" && find BUILD-INFO superstow-server web -type f -print0 | LC_ALL=C sort -z \
  | xargs -0 sha256sum > SHA256SUMS)

tar -C "$out" -cf - . >&3
