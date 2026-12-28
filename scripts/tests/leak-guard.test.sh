#!/usr/bin/env bash
# Tests for scripts/leak-guard.sh, with the pattern lefthook.yml really has.
# Each case runs both scans on one line, in a linked worktree of a throwaway
# repository: the local pattern file has to be found from there too.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
GUARD="$ROOT/scripts/leak-guard.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

LEAK_PATTERN="$(sed -n "s/^  leak-pattern: &leak-pattern '\(.*\)' #.*/\1/p" "$ROOT/lefthook.yml")"
[ -n "$LEAK_PATTERN" ] || { echo "FAIL: no leak-pattern in lefthook.yml"; exit 1; }
export LEAK_PATTERN

git init -q "$WORK/main"
cd "$WORK/main"
git config user.email test@example.com
git config user.name test
git config commit.gpgsign false
git commit -q --allow-empty -m base
git worktree add -q "$WORK/linked"
LOCAL="$WORK/main/.git/info/leak-patterns"
mkdir -p "$(dirname "$LOCAL")" # not every git template has it
cd "$WORK/linked"

check() {
  local name="$1" want="$2" got="$3"
  if [ "$got" -ne "$want" ]; then
    echo "FAIL: $name (exit $got, wanted $want)"
    failures=$((failures + 1))
  else
    echo "ok: $name"
  fi
}

# both <name> <expected exit> <line>
both() {
  local got=0
  printf 'fix: a thing\n\n%s\n' "$3" > "$WORK/message"
  "$GUARD" message "$WORK/message" 2>/dev/null || got=$?
  check "message: $1" "$2" "$got"
  got=0
  printf '%s\n' "$3" > file.txt
  git add file.txt
  "$GUARD" staged 2>/dev/null || got=$?
  check "staged: $1" "$2" "$got"
}

# Put together here, so that this file does not itself match the pattern.
record="AD""R-012"
folder="01-""notes/today"
linux="/ho""me/someone/code"
mac="/Us""ers/someone/code"

for where in "no local file" "a local file"; do
  if [ "$where" = "a local file" ]; then
    # A blank line, spaces, a Windows line ending, and no newline at the end.
    printf 'secret-(project|codename)\n\n   \n@alias\\.example\r\nlast-word' > "$LOCAL"
    both "$where, its first pattern" 1 "about Secret-Codename"
    both "$where, a line with a Windows ending" 1 "mail me@alias.example please"
    both "$where, a last line with no newline" 1 "the last-word"
  else
    both "$where, a word only a local file lists" 0 "about secret-codename"
  fi
  both "$where, plain words" 0 "nothing to see"
  both "$where, a decision record" 1 "see $record"
  both "$where, a numbered folder" 1 "in $folder"
  both "$where, a Linux home path" 1 "from $linux"
  both "$where, a macOS home path" 1 "from $mac"
  both "$where, a line starting with a plus sign" 1 "+ $record"
  both "$where, brackets in shell and links" 0 'if [[ -n $x ]]; then echo "[[A note]]"; fi'
done

got=0
printf 'see %s # leak-guard: allow\n' "$record" > file.txt
git add file.txt
"$GUARD" staged 2>/dev/null || got=$?
check "staged: the allow marker lets a line through" 0 "$got"

# A check that cannot run must refuse, not pass.
printf 'broken(\n' > "$LOCAL"
both "a pattern that is not a valid expression" 1 "nothing to see"
rm "$LOCAL"
mkdir "$LOCAL"
both "a local file that is not a file" 1 "nothing to see"
rmdir "$LOCAL"
LEAK_PATTERN="" both "no general pattern" 1 "nothing to see"

if [ "$failures" -ne 0 ]; then
  echo "$failures failed"
  exit 1
fi
echo "All leak guard tests passed."
