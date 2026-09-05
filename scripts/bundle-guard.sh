#!/usr/bin/env bash
# The shipped bundle must carry the desktop wiring, and must not carry the
# retired web client.
#
# One build ships now. What used to be two mutually-exclusive bundles is a
# single desktop one, and the guard's job changed with it: rather than checking
# that two builds do not contaminate each other, it checks that the one build
# has what it needs and nothing of the client that was cut.
#
# The web-client half matters more than it looks. Its code is still in the tree
# as the substrate the component suite runs on, selected under vitest and
# nowhere else. That fold is what stops a retired HTTP client -- one that seals
# note bodies for a server that does not exist -- from being shipped inside the
# desktop app. A fold that silently stops folding is invisible in a type check
# and in every unit test, so it is asserted against real build output.
#
# Usage: scripts/bundle-guard.sh   (builds once, ~1 minute)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
web="$root/apps/web"
out="$web/.output"

# Strings unique to desktop-only modules. Each is load-bearing: a UI string from
# the entry screen, a command name from the identity bridge, the Tauri event the
# realtime backend listens on, and the screen that answers "where are my notes".
DESKTOP_MARKERS=(
  "preparing your vault"
  "create_local_vault"
  "mondview://event"
  "Where your notes live"
)

# Strings that must NOT appear: the retired web client. Each is a literal that
# survives minification, taken from a module that only the test substrate loads.
WEB_CLIENT_MARKERS=(
  "there is no notes directory on the web"
)

fail=0

present() { grep -rqF "$1" "$out" 2>/dev/null; }

echo "==> building the desktop bundle"
(cd "$web" && VITE_DESKTOP=true bun run build >/dev/null)

for marker in "${DESKTOP_MARKERS[@]}"; do
  if ! present "$marker"; then
    echo "ERROR: the bundle is missing '$marker' -- the desktop wiring did not" >&2
    echo "       make it into the build." >&2
    fail=1
  fi
done

for marker in "${WEB_CLIENT_MARKERS[@]}"; do
  if present "$marker"; then
    echo "ERROR: the bundle contains the retired web client ('$marker')." >&2
    echo "       It is meant to be reachable only under the test runner. The" >&2
    echo "       fold in lib/transport/index.ts has stopped folding, and the" >&2
    echo "       app would ship an HTTP client that seals notes for a server" >&2
    echo "       that does not exist." >&2
    fail=1
  fi
done

if [ "$fail" -ne 0 ]; then
  echo >&2
  echo "[bundle-guard] failed." >&2
  exit 1
fi

echo "    the bundle carries the desktop wiring and none of the web client"
echo "[bundle-guard] ok."
