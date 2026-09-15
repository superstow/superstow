#!/usr/bin/env bash
# Build the desktop release artifacts: AppImage and .deb.
#
# Both come from one `cargo tauri build`; the targets live in tauri.conf.json so
# the packaging story is described in one place rather than split between a
# config and a flag here.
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
(cd "$repo_root/apps/shell" && VITE_DESKTOP=true bun run build)

echo "==> bundling"
(cd "$repo_root/apps/desktop" && NO_STRIP=true cargo tauri build)

# A built artifact that has never been started is an artifact nobody has
# checked. The bundler verifies the files exist; this verifies the thing runs,
# and runs twice against one vault, which is the check that was missing when a
# release shipped unable to open a vault it had made.
echo "==> production smoke"
"$repo_root/scripts/ui/production-smoke.sh"

# Every configured target must actually appear. A bundler that silently skips
# one would otherwise ship a release missing an artifact nobody noticed.
missing=0
for pattern in "appimage/*.AppImage" "deb/*.deb"; do
  # shellcheck disable=SC2086
  artifact="$(find $repo_root/target/release/bundle/${pattern%/*} -name "${pattern#*/}" -print -quit 2>/dev/null)"
  if [[ -z "$artifact" ]]; then
    echo "build reported success but produced no ${pattern#*/}" >&2
    missing=1
    continue
  fi
  echo "==> checksum $(basename "$artifact")"
  (cd "$(dirname "$artifact")" && sha256sum "$(basename "$artifact")" | tee "$(basename "$artifact").sha256")
  echo "built: $artifact"
done
exit "$missing"
