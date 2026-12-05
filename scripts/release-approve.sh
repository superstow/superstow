#!/usr/bin/env bash
# Ship a release CI built from main (release.yml), after checking it.
#
#   1. The commit must be on origin/main and have a draft release,
#      release-<first 12 of the commit>.
#   2. Rebuild that commit here with `just release-build`, from a temporary
#      worktree, with this machine's apps/shell/.env.local. The build runs in
#      the same pinned linux/amd64 image CI uses, so this machine needs only
#      git, just, gh (signed in) and podman or docker.
#   3. CI's SHA256SUMS must be byte-for-byte this build's. Otherwise stop:
#      signing would mean trusting CI's machine (the build is reproducible,
#      so a difference means a different input or a tampered build).
#   4. Sign SHA256SUMS with the maintainer key (scripts/release-sign.sh).
#   5. After a yes, upload SHA256SUMS.sig and publish the release, which
#      starts deploy.yml and puts it on production.
#
# Usage: scripts/release-approve.sh <commit> [signing key file]

set -euo pipefail

want="${1:?usage: scripts/release-approve.sh <commit> [signing key file]}"
key="${2:-}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

die() {
  echo "release-approve: $*" >&2
  exit 1
}

command -v gh >/dev/null || die "needs the GitHub CLI (gh), signed in"
[ -f apps/shell/.env.local ] || die "needs apps/shell/.env.local, the operator settings the release is built with"

git fetch --quiet origin main
sha="$(git rev-parse --verify --quiet "$want^{commit}")" || die "no commit $want here (after fetching origin main)"
git merge-base --is-ancestor "$sha" origin/main || die "$sha is not on origin/main"
tag="release-${sha:0:12}"

draft="$(gh release view "$tag" --json isDraft --jq .isDraft 2>/dev/null || true)"
case "$draft" in
  true) ;;
  false) die "$tag is already published" ;;
  *) die "no release $tag yet: is release.yml still running for $sha? (gh run list --workflow release.yml)" ;;
esac

work="$(mktemp -d)"
cleanup() {
  git -C "$ROOT" worktree remove --force "$work/src" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

gh release download "$tag" --pattern SHA256SUMS --dir "$work/ci"
git worktree add --quiet --detach "$work/src" "$sha"
cp apps/shell/.env.local "$work/src/apps/shell/.env.local"
echo "Rebuilding $sha to compare with CI's build..."
(cd "$work/src" && just release-build "$work/release")

if ! cmp -s "$work/ci/SHA256SUMS" "$work/release/SHA256SUMS"; then
  echo "CI's build of $sha is not this one. Files that differ (< CI, > here):" >&2
  diff <(LC_ALL=C sort -k2 "$work/ci/SHA256SUMS") <(LC_ALL=C sort -k2 "$work/release/SHA256SUMS") | head -40 >&2 || true
  die "not signing. If BUILD-INFO differs, compare the settings in it with apps/shell/.env.local and the SHELL_ENV_LOCAL secret."
fi
echo "CI's build matches this one: $(wc -l < "$work/release/SHA256SUMS") files."

"$ROOT/scripts/release-sign.sh" "$work/release" "$key"

read -r -p "Publish $tag and deploy $sha to production? [y/N] " answer
case "$answer" in
  y | Y | yes) ;;
  *) die "not published; nothing was uploaded" ;;
esac

gh release upload "$tag" "$work/release/SHA256SUMS.sig" --clobber
gh release edit "$tag" --draft=false
echo "Published $tag. deploy.yml is shipping it:"
echo "  gh run list --workflow deploy.yml --limit 1"
echo "  https://superstow.com/api/v1/health should report commit $sha"
