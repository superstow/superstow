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

git init -q --template= "$WORK/main"
cd "$WORK/main"
git config user.email test@example.com
git config user.name test
git config commit.gpgsign false
git commit -q --allow-empty -m base
git worktree add -q "$WORK/linked"
LOCAL="$WORK/main/.git/info/leak-patterns"
mkdir -p "$(dirname "$LOCAL")"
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
lower="ad""r"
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
  both "$where, the acronym in lower case" 1 "see the $lower for why"
  both "$where, a match on a line that is not valid UTF-8" 1 $'\xff\xfe '"$record"
  both "$where, a number and a word" 0 "a 64-bit value kept for 30-day trials"
  both "$where, a users path in an API" 0 "GET /api/users/42/notes"
  both "$where, brackets in shell and links" 0 'if [[ -n $x ]]; then echo "[[A note]]"; fi'
done

got=0
printf 'see %s # leak-guard: allow\n' "$record" > file.txt
git add file.txt
"$GUARD" staged 2>/dev/null || got=$?
check "staged: the allow marker lets a line through" 0 "$got"

# With no local file the check says that it looked for less.
notice() { "$GUARD" message "$WORK/message" 2>&1 | grep -c leak-patterns || true; }
printf 'fix: a thing\n' > "$WORK/message"
check "no notice while there is a local file" 0 "$(notice)"
mv "$LOCAL" "$WORK/kept"
check "one line of notice without one" 1 "$(notice)"
mv "$WORK/kept" "$LOCAL"

# Through git itself, which tells the hook whether an editor was opened. What
# git strips from an edited message is not looked at; what it keeps is.
mkdir -p "$WORK/hooks"
printf '#!/bin/sh\nexec "%s" message "$1"\n' "$GUARD" > "$WORK/hooks/commit-msg"
chmod +x "$WORK/hooks/commit-msg"
git config core.hooksPath "$WORK/hooks"
git reset -q
through_git() {
  local name="$1" want="$2" got=0
  shift 2
  git commit -q --allow-empty "$@" 2>/dev/null || got=$?
  check "git commit: $name" "$want" "$got"
}
scissors="# ------------------------ >8 ------------------------"
# edited <text>: an editor that leaves this text as the message.
edited() {
  printf '%s\n' "$1" > "$WORK/text"
  printf '#!/bin/sh\ncp "%s" "$1"\n' "$WORK/text" > "$WORK/editor"
  chmod +x "$WORK/editor"
  export GIT_EDITOR="$WORK/editor"
}
edited "fix: a thing
# On branch $record"
through_git "a comment line git drops" 0
edited "fix: a thing
$scissors
+see $record"
through_git "the diff under the scissors line" 0 --verbose
edited "fix: a thing for $record"
through_git "an edited message" 1
through_git "a # line that -m keeps" 1 -m "fix: a thing" -m "# see $record"
edited "fix: a thing
# see $record"
git config core.commentChar ";"
through_git "a # line that is not a comment" 1
git config --unset core.commentChar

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
