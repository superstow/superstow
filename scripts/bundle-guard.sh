#!/usr/bin/env bash
# The shipped bundle must carry the desktop wiring, and must not carry the
# retired browser client.
#
# One build ships. What used to be two mutually-exclusive bundles is a single
# desktop one, and the browser client has been DELETED -- the transport, the
# API client, the mock server and the browser crypto module are no longer in
# the tree, and the component suite runs over the IPC transport against the
# fake engine. The guard's remaining job is to prove the build stays that way:
# no HTTP client machinery, no server-routed fetches, no browser-side sealing.
# A regression that reintroduces any of it would be invisible to a type check
# and to every unit test, so it is asserted against real build output.
#
# Usage: scripts/bundle-guard.sh   (builds once, ~1 minute)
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

# Strings that must NOT appear: the retired browser client. Each is a literal
# that survives minification, from a module that must never return to the
# build: the HTTP transport's notes-directory refusal, the API client's server
# base path, and the mock server's dev marker.
WEB_CLIENT_MARKERS=(
  "there is no notes directory on the web"
  "/api/v1/"
  "[remstow] mock API installed"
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
    echo "ERROR: the bundle contains retired browser-client machinery" >&2
    echo "       ('$marker'). The client was deleted; if this string is back," >&2
    echo "       a transport, API client or mock has been reintroduced." >&2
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
