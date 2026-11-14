#!/usr/bin/env bash
# Tests for scripts/branch-guard.sh. Each case feeds it the line git gives a
# pre-push hook, inside a throwaway repository holding three commits: A, B
# on top of A, and C on another branch from A.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
GUARD="$ROOT/scripts/branch-guard.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0
ZERO=0000000000000000000000000000000000000000

cd "$WORK"
git init -q
git config user.email test@example.com
git config user.name test
git config commit.gpgsign false
git commit -q --allow-empty -m A
A="$(git rev-parse HEAD)"
git commit -q --allow-empty -m B
B="$(git rev-parse HEAD)"
git checkout -q -b side "$A"
git commit -q --allow-empty -m C
C="$(git rev-parse HEAD)"
MISSING=1234567890123456789012345678901234567890

# case <name> <expected exit> <remote ref> <local sha> <remote sha>
case_() {
  local name="$1" want="$2" ref="$3" local_sha="$4" remote_sha="$5" got=0
  printf 'refs/heads/x %s %s %s\n' "$local_sha" "$ref" "$remote_sha" | "$GUARD" 2>/dev/null || got=$?
  if [ "$got" -ne "$want" ]; then
    echo "FAIL: $name (exit $got, wanted $want)"
    failures=$((failures + 1))
  else
    echo "ok: $name"
  fi
}

case_ "any push to main is refused" 1 refs/heads/main "$B" "$A"
case_ "creating main is refused" 1 refs/heads/main "$B" "$ZERO"
case_ "a fast-forward of develop passes" 0 refs/heads/develop "$B" "$A"
case_ "creating develop passes" 0 refs/heads/develop "$A" "$ZERO"
case_ "a force push to develop is refused" 1 refs/heads/develop "$C" "$B"
case_ "deleting develop is refused" 1 refs/heads/develop "$ZERO" "$B"
case_ "develop ahead on the remote is refused" 1 refs/heads/develop "$B" "$MISSING"
case_ "a feature branch passes" 0 refs/heads/feature/x "$C" "$B"

# Several refs in one push: one bad line fails the push.
got=0
printf 'refs/heads/a %s refs/heads/feature/a %s\nrefs/heads/b %s refs/heads/main %s\n' \
  "$B" "$ZERO" "$B" "$A" | "$GUARD" 2>/dev/null || got=$?
if [ "$got" -ne 1 ]; then
  echo "FAIL: a push naming main among other refs (exit $got)"
  failures=$((failures + 1))
else
  echo "ok: a push naming main among other refs is refused"
fi

if [ "$failures" -gt 0 ]; then
  echo "$failures branch-guard test(s) failed"
  exit 1
fi
echo "branch-guard: all tests passed"
