#!/usr/bin/env bash
# The desktop build and the web build must not contaminate each other.
#
# Both are produced from one frontend source tree, and which one you get is
# decided by build-time constants that Rollup folds. That folding is load-bearing
# in two directions:
#
#   - the web bundle must not ship the Tauri API or the desktop screens, which
#     would be dead weight and would reference an IPC bridge that does not exist
#     in a browser;
#   - the desktop bundle must actually contain them, or the app silently falls
#     back to the HTTP transport and talks to a server that is not there.
#
# Neither failure shows up in a type check or a unit test — under vitest the
# constants always resolve to the web branch — so it is asserted against real
# build output.
#
# Usage: scripts/bundle-guard.sh   (builds both, ~2 minutes)
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
web="$root/apps/web"
out="$web/.output"

# Strings unique to desktop-only modules. Each is load-bearing: a UI string from
# the entry screen, a command name from the identity bridge, and the Tauri event
# the realtime backend listens on.
DESKTOP_MARKERS=(
  "preparing your vault"
  "create_local_vault"
  "mondview://event"
  # The notes directory. A browser has no folder to hand over, so this card is
  # folded out of the web build; here it must be present, or the desktop app
  # would ship without the one screen that answers "where are my notes".
  "Where your notes live"
)

# Strings that must appear in the WEB bundle and NOT in the desktop one: a
# capability the desktop webview does not have, folded out at build time.
#
# Folder picking is `webkitdirectory`, a Chrome and Safari feature. WebKitGTK
# accepts the attribute, ignores it, and opens an ordinary file chooser, where
# clicking a folder navigates into it and there is no way to finish. The button
# therefore has to be absent from the desktop build rather than merely
# non-functional in it, and a fold that silently stops folding is invisible.
WEB_ONLY_MARKERS=(
  "Choose folder"
)

fail=0

present() { grep -rqF "$1" "$out" 2>/dev/null; }

echo "==> building the web bundle"
(cd "$web" && bun run build >/dev/null)

for marker in "${DESKTOP_MARKERS[@]}"; do
  if present "$marker"; then
    echo "ERROR: the web bundle contains desktop-only code: '$marker'" >&2
    fail=1
  fi
done
if present "@tauri-apps"; then
  echo "ERROR: the web bundle contains the Tauri API." >&2
  fail=1
fi
for marker in "${WEB_ONLY_MARKERS[@]}"; do
  if ! present "$marker"; then
    echo "ERROR: the web bundle is missing '$marker' — the fold is inverted or" >&2
    echo "       the string moved, so the web build lost a capability it has." >&2
    fail=1
  fi
done
[ "$fail" -eq 0 ] && echo "    web bundle is clean"

echo "==> building the desktop bundle"
(cd "$web" && VITE_DESKTOP=true bun run build >/dev/null)

for marker in "${DESKTOP_MARKERS[@]}"; do
  if ! present "$marker"; then
    echo "ERROR: the desktop bundle is missing '$marker' — it would fall back" >&2
    echo "       to the HTTP transport and talk to a server that is not there." >&2
    fail=1
  fi
done
for marker in "${WEB_ONLY_MARKERS[@]}"; do
  if present "$marker"; then
    echo "ERROR: the desktop bundle contains web-only capability '$marker'." >&2
    echo "       The webview cannot open a folder picker, so the control would" >&2
    echo "       lead somewhere with no way to finish." >&2
    fail=1
  fi
done
[ "$fail" -eq 0 ] && echo "    desktop bundle carries its own transport"

if [ "$fail" -ne 0 ]; then
  echo >&2
  echo "[bundle-guard] failed." >&2
  exit 1
fi

echo "[bundle-guard] ok."
