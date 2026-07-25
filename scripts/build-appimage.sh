#!/usr/bin/env bash
# Build the desktop AppImage.
#
# One command, because a release should not be a remembered ritual. Builds the
# frontend first so a stale bundle cannot ship, then bundles.
#
# NO_STRIP is not optional on a current toolchain: linuxdeploy ships its own
# `strip`, which cannot parse the `.relr.dyn` sections modern glibc emits, and
# fails on nearly every bundled library. Skipping the strip costs some size and
# is the difference between a build and no build.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "==> building the frontend"
# VITE_DESKTOP folds the transport + realtime singletons to their IPC/Tauri
# branches, so the bundle this AppImage ships talks to the local engine.
(cd "$repo_root/apps/web" && VITE_DESKTOP=true bun run build)

echo "==> bundling the AppImage"
(cd "$repo_root/apps/desktop" && NO_STRIP=true cargo tauri build)

artifact="$(find "$repo_root/target/release/bundle/appimage" -name '*.AppImage' -print -quit)"
if [[ -z "$artifact" ]]; then
  echo "build reported success but produced no AppImage" >&2
  exit 1
fi

echo "==> checksum"
(cd "$(dirname "$artifact")" && sha256sum "$(basename "$artifact")" | tee "$(basename "$artifact").sha256")

echo
echo "built: $artifact"
