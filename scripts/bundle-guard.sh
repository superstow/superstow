#!/usr/bin/env bash
# Two bundles ship from one shell, and neither may carry the other's wiring.
#
# The web app seals notes in the browser and talks to the API server over HTTP.
# The desktop app sends plaintext to its local engine over Tauri IPC. Which one
# a build gets is decided by `VITE_DESKTOP` at build time, folded to a literal
# so Rollup drops the branch not taken. A regression that leaks one into the
# other is invisible to a type check and to every unit test, so it is asserted
# against real build output.
#
# Usage: scripts/bundle-guard.sh   (builds twice, ~2 minutes)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
web="$root/apps/shell"
out="$web/.output"

# Strings unique to desktop-only modules. Each is load-bearing: a UI string from
# the entry screen, a command name from the identity bridge, the Tauri event the
# realtime backend listens on, and the screen that answers "where are my notes".
DESKTOP_MARKERS=(
  "preparing your vault"
  "create_local_vault"
  "remstow://event"
  "Where your notes live"
)

# Strings unique to the web client, each a literal that survives minification:
# the HTTP transport's refusal wording, the API client's server base path, the
# WebSocket route the web realtime backend connects to, and copy from the web
# unlock and sign-up screens (loaded lazily, so they only stay out of the
# desktop build if the fold drops the dynamic import too).
WEB_MARKERS=(
  "is not available in the web app"
  "/api/v1"
  "/api/v1/ws"
  "Your key was cleared when the page reloaded"
  "Receive your account number"
)

fail=0

present() { grep -rqF "$1" "$out" 2>/dev/null; }

# The browser crypto ships as a wasm file, which a string marker cannot see.
# Only the web app derives keys in the browser.
has_crypto_wasm() { find "$out" -name 'remstow_crypto*.wasm' 2>/dev/null | grep -q .; }

expect_present() {
  local build="$1" marker="$2"
  if ! present "$marker"; then
    echo "ERROR: the $build bundle is missing '$marker' -- its own wiring did" >&2
    echo "       not make it into the build." >&2
    fail=1
  fi
}

expect_absent() {
  local build="$1" marker="$2" other="$3"
  if present "$marker"; then
    echo "ERROR: the $build bundle contains $other wiring ('$marker')." >&2
    echo "       The build-time fold did not drop the branch it should have." >&2
    fail=1
  fi
}

echo "==> building the desktop bundle"
rm -rf "$out"
(cd "$web" && VITE_DESKTOP=true bun run build >/dev/null)
for marker in "${DESKTOP_MARKERS[@]}"; do expect_present desktop "$marker"; done
for marker in "${WEB_MARKERS[@]}"; do expect_absent desktop "$marker" web; done
if has_crypto_wasm; then
  echo "ERROR: the desktop bundle ships the browser crypto wasm. The desktop" >&2
  echo "       derives keys in Rust; something imports lib/crypto in its graph." >&2
  fail=1
fi

echo "==> building the web bundle"
rm -rf "$out"
(cd "$web" && bun run build >/dev/null)
for marker in "${WEB_MARKERS[@]}"; do expect_present web "$marker"; done
for marker in "${DESKTOP_MARKERS[@]}"; do expect_absent web "$marker" desktop; done
if ! has_crypto_wasm; then
  echo "ERROR: the web bundle is missing the browser crypto wasm." >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  echo >&2
  echo "[bundle-guard] failed." >&2
  exit 1
fi

echo "    each bundle carries its own wiring and none of the other's"
echo "[bundle-guard] ok."
