#!/usr/bin/env bash
# Supply-chain guard for bun.lock.
#
# Two checks, both cheap enough to run on every commit that touches the
# lockfile:
#
#   1. Policy: reject non-registry sources. Every dependency should resolve
#      via the npm registry. Git refs, tarball URLs, filesystem paths, and
#      github: shorthand are common smuggling vectors and never legitimate
#      in this repo. This is a hard repo policy — no vulnerability database
#      will flag it, so we enforce it locally.
#
#   2. Known vulnerabilities: delegate to `bun audit`, which queries the
#      npm registry's GHSA-backed audit endpoint. Auto-updates with no
#      hand-curated denylist to maintain. `--audit-level=high` blocks on
#      high/critical advisories (the TanStack "Mini Shai-Hulud" worm is
#      critical, so it triggers).
#
# Exits non-zero on any hit so lefthook can block the commit / push.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOCK="${1:-$ROOT/bun.lock}"

if [ ! -f "$LOCK" ]; then
  echo "[lockfile-guard] no lockfile at $LOCK — nothing to scan."
  exit 0
fi

fail=0

# 1. Policy: non-registry sources.
#
# Bun's text lockfile stores registry resolutions as plain semver strings and
# embeds full URLs only for non-registry sources, so any URL scheme or
# git-ref prefix on a value line is a flag.
if grep -nE '"(git\+|github:|git:|file:|http:|https://[^"]*\.tgz)' "$LOCK" >&2; then
  echo "" >&2
  echo "ERROR: bun.lock contains non-registry dependency sources." >&2
  echo "Every dependency must resolve through the npm registry. Replace" >&2
  echo "the offending entry with a published version before re-running." >&2
  fail=1
fi

# 2. Known CVEs via bun audit.
#
# Runs against the workspace from $ROOT so it uses the staged lockfile in
# the normal commit path. Network call, but typically sub-second.
if ! ( cd "$ROOT" && bun audit --audit-level=high ); then
  echo "" >&2
  echo "ERROR: bun audit reported high/critical advisories. Bump the" >&2
  echo "affected packages to patched versions before re-running." >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  echo "" >&2
  echo "[lockfile-guard] supply-chain check failed." >&2
  exit 1
fi

echo "[lockfile-guard] ok."
