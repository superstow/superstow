#!/usr/bin/env bash
# Sign a release's SHA256SUMS (written by `just release-build`) as
# SHA256SUMS.sig, with the maintainer's SSH signing key: the key git signs
# commits with, unless a key file is given. The production server refuses a
# release without a valid signature by a key it pins, so whoever holds the
# deploy key alone cannot ship a changed build.
#
# Compare SHA256SUMS with an independent rebuild of the same commit before
# signing: the signature says "these are the files that commit builds".
#
# Usage: scripts/release-sign.sh [release dir] [key file]

set -euo pipefail

dir="${1:-release}"
key="${2:-$(git config user.signingkey || true)}"
key="${key/#\~/$HOME}"
if [ -z "$key" ] || [ ! -f "$key" ]; then
  echo "Needs the SSH signing key: set git's user.signingkey to its file, or pass the file." >&2
  exit 1
fi
key="$(realpath "$key")"
cd "$dir"

refuse() {
  echo "Not signing $dir: $1" >&2
  exit 1
}

# Sign only a release that is exactly what SHA256SUMS lists, as the server
# checks it: plain files only, each one listed and matching, and a BUILD-INFO
# (listed too) that names the commit.
[ -f SHA256SUMS ] || refuse "no SHA256SUMS (run just release-build)"
bad="$(find . ! -type f ! -type d -print -quit)"
[ -z "$bad" ] || refuse "$bad is not a plain file; the server refuses a release holding one"
# The server's own line check: a leading backslash marks a name sha256sum had
# to escape, and the server refuses that.
bad="$(grep -nvm1 '^[0-9a-f]\{64\}  [^\\]' SHA256SUMS || true)"
[ -z "$bad" ] || refuse "SHA256SUMS line ${bad%%:*} is one the server refuses (an escaped or backslash name)"
if ! diff <(sed 's/^[0-9a-f]\{64\}  //' SHA256SUMS | LC_ALL=C sort) \
  <(find . -type f ! -path ./SHA256SUMS ! -path ./SHA256SUMS.sig | sed 's|^\./||' | LC_ALL=C sort) >&2; then
  refuse "SHA256SUMS does not list exactly its files (< listed only, > present only)"
fi
sha256sum --check --strict --quiet SHA256SUMS >&2 || refuse "a file does not match SHA256SUMS"
commit="$(sed -n '1s/^commit \([0-9a-f]\{40\}\)$/\1/p' BUILD-INFO 2>/dev/null || true)"
[ -n "$commit" ] || refuse "BUILD-INFO is missing or does not start with the commit"

rm -f SHA256SUMS.sig
ssh-keygen -q -Y sign -f "$key" -n superstow-release SHA256SUMS
echo "Signed the release of commit $commit: $dir/SHA256SUMS.sig"
