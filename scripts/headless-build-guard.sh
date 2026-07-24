#!/usr/bin/env bash
# The desktop shell must never enter the default workspace build.
#
# `cargo build`, `cargo test` and CI run the workspace's default members. If the
# desktop crate — or any GUI dependency — reaches that set, every headless build
# starts requiring GTK and webkit system libraries. That failure surfaces far
# from its cause (a CI image, someone else's machine), so it is guarded here.
#
# The crate stays a workspace *member* so it shares one lockfile; it is kept out
# of `default-members`. This checks that arrangement still holds.
set -euo pipefail

default_members="$(cargo tree --depth 0 2>/dev/null | grep -oE '^mondview-[a-z-]+' | sort -u)"

if grep -qx "mondview-desktop" <<<"$default_members"; then
  echo "headless-build-guard: mondview-desktop is in the default workspace build." >&2
  echo "  Keep it in [workspace] members but out of default-members." >&2
  exit 1
fi

for pkg in $default_members; do
  if cargo tree -p "$pkg" -e normal 2>/dev/null \
      | grep -qiE '\b(gtk|webkit2gtk|tauri|wry|tao)\b'; then
    echo "headless-build-guard: '$pkg' is in the default build and pulls GUI deps." >&2
    echo "  A headless build of this workspace now needs GTK/webkit." >&2
    exit 1
  fi
done
