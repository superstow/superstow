#!/usr/bin/env bash
# Build the browser crypto package (packages/crypto-wasm/pkg) from
# crates/superstow-crypto-wasm, with nothing but pinned tools touching it.
#
# wasm-pack, left to itself, downloads wasm-bindgen and binaryen's wasm-opt
# from GitHub with no checksum (or takes any wasm-opt on PATH), and wasm-opt
# rewrites the module after the compiler is done. So:
#
#   - wasm-pack must be WASM_PACK_VERSION, and runs with `--mode no-install`,
#     so it downloads nothing.
#   - wasm-bindgen must already be on PATH at the version Cargo.lock pins.
#   - wasm-opt is off (Cargo.toml of the crate).
#   - Afterwards the module is compared with what wasm-bindgen alone makes of
#     the compiler's output. Any other tool in between fails the build.
#   - The module that ships is wasm-bindgen's output without its `producers`
#     section. That section only names the tools, and wasm-bindgen's own
#     entry differs by how it was installed ("0.2.122 (ddd322514)" from the
#     prebuilt binary CI uses, "0.2.122" from `cargo install`), which made
#     the same commit build differently on two machines.
#
# CI's test jobs install both tools at these versions, checksummed, through
# taiki-e/install-action, reading them from `--print-versions`. Releases take
# them from the release image (scripts/release-image/Containerfile), which
# pins the same versions.
#
# Usage: scripts/build-crypto-wasm.sh [--print-versions]

set -euo pipefail

WASM_PACK_VERSION=0.15.0

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CRATE="$ROOT/crates/superstow-crypto-wasm"
OUT="$ROOT/packages/crypto-wasm/pkg"
NAME=superstow_crypto

bindgen_version="$(awk '
  $0 == "name = \"wasm-bindgen\"" { found = 1; next }
  found && /^version = / { gsub(/"/, "", $3); print $3; exit }
' "$ROOT/Cargo.lock")"
if [ -z "$bindgen_version" ]; then
  echo "No wasm-bindgen in Cargo.lock." >&2
  exit 1
fi

if [ "${1:-}" = "--print-versions" ]; then
  echo "wasm-pack=$WASM_PACK_VERSION"
  echo "wasm-bindgen=$bindgen_version"
  exit 0
fi

# `<tool> --version` prints "<tool> <version>" (wasm-bindgen may add more).
check_version() {
  local tool="$1" want="$2" install="$3" have
  have="$("$tool" --version 2>/dev/null | awk '{ print $2; exit }' || true)"
  if [ "$have" != "$want" ]; then
    echo "Needs $tool $want on PATH, found ${have:-none}. Install it with:" >&2
    echo "  $install" >&2
    exit 1
  fi
}
check_version wasm-pack "$WASM_PACK_VERSION" \
  "cargo install --locked wasm-pack --version $WASM_PACK_VERSION"
check_version wasm-bindgen "$bindgen_version" \
  "cargo install --locked wasm-bindgen-cli --version $bindgen_version"

# The package is built in a temp folder and only moved into place once the
# comparison below passes, so a rewritten module never lands in pkg.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# The remap keeps the home folder out of the panic locations the wasm carries
# (dependency sources live under ~/.cargo), since the browser is served the
# file as is. `--no-pack` preserves the tracked package.json.
RUSTFLAGS="--remap-path-prefix=$HOME=~" wasm-pack build "$CRATE" \
  --mode no-install \
  --target bundler \
  --out-dir "$work/pkg" \
  --out-name "$NAME" \
  --no-pack

target_dir="${CARGO_TARGET_DIR:-$ROOT/target}"
compiled="$target_dir/wasm32-unknown-unknown/release/superstow_crypto_wasm.wasm"
wasm-bindgen "$compiled" --out-dir "$work/direct" --typescript --target bundler --out-name "$NAME"
if ! cmp -s "$work/direct/${NAME}_bg.wasm" "$work/pkg/${NAME}_bg.wasm"; then
  echo "The built ${NAME}_bg.wasm differs from wasm-bindgen's output for the" >&2
  echo "compiled module: something rewrote it after the compiler. pkg is left as it was." >&2
  exit 1
fi
wasm-bindgen "$compiled" --out-dir "$work/bare" --typescript --target bundler --out-name "$NAME" \
  --remove-producers-section
cp "$work/bare/${NAME}_bg.wasm" "$work/pkg/${NAME}_bg.wasm"
rm -rf "$OUT"
mv "$work/pkg" "$OUT"
echo "Crypto wasm built; ${NAME}_bg.wasm is wasm-bindgen's output, minus the producers section."
