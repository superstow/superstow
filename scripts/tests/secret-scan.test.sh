#!/usr/bin/env bash
# Tests for scripts/secret-scan.sh as a real pre-commit hook, over the ways to
# commit that give git a different index. A stand-in for trufflehog refuses
# input that holds a marker word, so this needs neither the tool nor a key.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

mkdir -p "$WORK/bin" "$WORK/hooks"
printf '#!/bin/sh\nif grep -q FAKE_KEY; then exit 183; fi\n' > "$WORK/bin/trufflehog"
printf '#!/bin/sh\nexec "%s/scripts/secret-scan.sh"\n' "$ROOT" > "$WORK/hooks/pre-commit"
chmod +x "$WORK/bin/trufflehog" "$WORK/hooks/pre-commit"
export PATH="$WORK/bin:$PATH"

git init -q --template= "$WORK/main"
cd "$WORK/main"
git config user.email test@example.com
git config user.name test
git config commit.gpgsign false
echo base > a.txt
echo base > b.txt
git add .
git commit -q -m base
git config core.hooksPath "$WORK/hooks"
git worktree add -q "$WORK/linked"

report() {
  if [ "$2" = "$3" ]; then echo "ok: $1"; else
    echo "FAIL: $1 (got '$2', wanted '$3')"
    failures=$((failures + 1))
  fi
}

# commit_as <how>: commit a change to a.txt that way.
commit_as() {
  case "$1" in
    add) git add a.txt && git commit -q -m x ;;
    all) git commit -q -a -m x ;;
    path) git commit -q -m x a.txt ;;
  esac
}

for tree in main linked; do
  cd "$WORK/$tree"
  for how in add all path; do
    before="$(git rev-parse HEAD)"
    echo "FAKE_KEY" > a.txt
    commit_as "$how" 2>/dev/null || true
    report "$tree, $how: a key is refused" "$(git rev-parse HEAD)" "$before"
    git reset -q --hard
    echo "$how in $tree" > a.txt
    commit_as "$how" || true
    report "$tree, $how: a clean change lands whole" "$(git show --format= --name-only HEAD)" a.txt
  done
done

# Taking a key out is not adding one.
git config core.hooksPath /dev/null
echo "FAKE_KEY" > a.txt
git commit -q -a -m "with a key"
git config core.hooksPath "$WORK/hooks"
echo gone > a.txt
git commit -q -a -m "without it" || true
report "removing a key is allowed" "$(git log -1 --format=%s)" "without it"

# A scan that cannot run must refuse.
echo "more" > a.txt
printf '#!/bin/sh\ncat > /dev/null\nexit 1\n' > "$WORK/bin/trufflehog"
git commit -q -a -m broken 2>/dev/null || true
report "trufflehog failing refuses" "$(git log -1 --format=%s)" "without it"
printf '#!/bin/sh\ncat > /dev/null\n' > "$WORK/bin/trufflehog"
got=0
(cd "$WORK" && "$ROOT/scripts/secret-scan.sh") > /dev/null 2>&1 || got=$?
report "git diff failing refuses" "$([ "$got" -ne 0 ] && echo refused)" refused

if [ "$failures" -ne 0 ]; then
  echo "$failures failed"
  exit 1
fi
echo "All secret scan tests passed."
