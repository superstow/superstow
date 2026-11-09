#!/usr/bin/env bash
# Tests for scripts/release-sign.sh. Each case lays out a small release the
# way `just release-build` does, changes one thing, and runs the script with a
# throwaway key. A signed release must verify as the production server checks
# it: an SSH signature in the "superstow-release" namespace.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SIGN="$ROOT/scripts/release-sign.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

KEYS="$WORK/keys"
mkdir "$KEYS"
ssh-keygen -q -t ed25519 -N "" -C test -f "$KEYS/signer"
echo "test@example.com namespaces=\"superstow-release\" $(cat "$KEYS/signer.pub")" > "$KEYS/allowed_signers"

# release <name>: superstow-server, web/ and BUILD-INFO, with SHA256SUMS over all of them.
release() {
  local dir="$WORK/$1"
  mkdir -p "$dir/web/assets"
  printf 'binary\n' > "$dir/superstow-server"
  printf '<!doctype html>\n' > "$dir/web/index.html"
  printf 'console.log(1)\n' > "$dir/web/assets/client.js"
  printf 'commit 0123456789abcdef0123456789abcdef01234567\n' > "$dir/BUILD-INFO"
  (cd "$dir" && find BUILD-INFO superstow-server web -type f -print0 | LC_ALL=C sort -z \
    | xargs -0 sha256sum > SHA256SUMS)
}

verifies() {
  ssh-keygen -Y verify -f "$KEYS/allowed_signers" -I test@example.com -n superstow-release \
    -s "$1/SHA256SUMS.sig" < "$1/SHA256SUMS" > /dev/null 2>&1
}

# expect <signed|refused> <case> <release name> <output fragment>
expect() {
  local want="$1" name="$2" dir="$WORK/$3" fragment="$4" rc=0 out ok=1
  out="$("$SIGN" "$dir" "$KEYS/signer" 2>&1)" || rc=$?
  if [ "$want" = signed ]; then
    { [ "$rc" -eq 0 ] && verifies "$dir"; } || ok=0
  else
    { [ "$rc" -ne 0 ] && [ ! -e "$dir/SHA256SUMS.sig" ]; } || ok=0
  fi
  if [ "$ok" -eq 0 ] || [[ "$out" != *"$fragment"* ]]; then
    echo "FAIL $name (exit $rc), wanted $want with \"$fragment\":"
    echo "${out:-<no output>}" | sed 's/^/    /'
    failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

release good
expect signed "a complete release is signed for the server's check" good "0123456789abcdef"

release resign
"$SIGN" "$WORK/resign" "$KEYS/signer" > /dev/null
printf 'console.log(2)\n' > "$WORK/resign/web/assets/client.js"
(cd "$WORK/resign" && find BUILD-INFO superstow-server web -type f -print0 | LC_ALL=C sort -z \
  | xargs -0 sha256sum > SHA256SUMS)
expect signed "signing again replaces the old signature" resign ""

release changed
printf 'leak(keys)\n' > "$WORK/changed/web/assets/client.js"
expect refused "a file changed after the build is not signed" changed "client.js"

release unlisted
printf 'leak(keys)\n' > "$WORK/unlisted/web/assets/extra.js"
expect refused "a file SHA256SUMS does not list is not signed" unlisted "web/assets/extra.js"

release link
ln -s "$WORK/link/web/index.html" "$WORK/link/web/copy.html"
expect refused "a symlink, which the server refuses, is not signed" link "copy.html"

release no-sums
rm "$WORK/no-sums/SHA256SUMS"
expect refused "a release with no SHA256SUMS is not signed" no-sums "SHA256SUMS"

release no-commit
printf 'bun 1.3.13\n' > "$WORK/no-commit/BUILD-INFO"
(cd "$WORK/no-commit" && find BUILD-INFO superstow-server web -type f -print0 | LC_ALL=C sort -z \
  | xargs -0 sha256sum > SHA256SUMS)
expect refused "a BUILD-INFO that names no commit is not signed" no-commit "BUILD-INFO"

# The server refuses any SHA256SUMS line that is not "<64 hex>  <name>" with a
# name that does not start with a backslash: that is how sha256sum marks a
# name it had to escape. A release it would refuse is not signed either.
release escaped
printf 'x\n' > "$WORK/escaped/web/a"$'\n'"b.js"
(cd "$WORK/escaped" && find BUILD-INFO superstow-server web -type f -print0 | LC_ALL=C sort -z \
  | xargs -0 sha256sum > SHA256SUMS)
expect refused "a name sha256sum had to escape is not signed" escaped "the server refuses"

release backslash
printf 'x\n' > "$WORK/backslash/\\top.js"
(cd "$WORK/backslash" && find BUILD-INFO superstow-server web -type f -print0 | LC_ALL=C sort -z \
  | xargs -0 sha256sum > SHA256SUMS \
  && printf '%s  %s\n' "$(sha256sum < '\top.js' | cut -d' ' -f1)" '\top.js' >> SHA256SUMS)
expect refused "a listed name starting with a backslash is not signed" backslash "the server refuses"

if [ "$failures" -ne 0 ]; then
  echo "$failures case(s) failed"
  exit 1
fi
echo "all cases passed"
