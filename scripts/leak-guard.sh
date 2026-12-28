#!/usr/bin/env bash
# Refuse a commit that carries something private: lefthook.yml runs this over
# the commit message and over the lines a commit adds.
#
# Usage: scripts/leak-guard.sh message <commit message file>
#        scripts/leak-guard.sh staged
#
# What counts as private comes from two places:
#
#   - $LEAK_PATTERN: the general pattern, committed in lefthook.yml.
#   - info/leak-patterns in the repository's shared git folder
#     ($(git rev-parse --git-common-dir)/info/leak-patterns): one extended
#     regular expression per line, matched case-insensitively. It is for the
#     words that would themselves give something away if they were listed in a
#     public file. git never commits it, every worktree reads the same one, and
#     without it only the general pattern applies.
#
# A staged line that holds `leak-guard: allow` is skipped. A message has no such
# way out. Anything that stops the check from running fails the commit.

set -euo pipefail

die() {
  echo "ERROR: the leak-signature check could not run: $*" >&2
  exit 1
}

[ -n "${LEAK_PATTERN:-}" ] || die "LEAK_PATTERN is not set"
patterns=(-e "$LEAK_PATTERN")

common="$(git rev-parse --git-common-dir)" || die "no git folder"
local_patterns="$common/info/leak-patterns"
if [ -e "$local_patterns" ] || [ -L "$local_patterns" ]; then
  { [ -f "$local_patterns" ] && [ -r "$local_patterns" ]; } || die "cannot read $local_patterns"
  # An empty expression matches every line, so blank lines are left out.
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [ -n "${line//[[:space:]]/}" ] || continue
    patterns+=(-e "$line")
  done < "$local_patterns"
fi

case "${1:-}" in
  message)
    text="$(cat -- "${2:?usage: scripts/leak-guard.sh message <file>}")" || die "cannot read the message"
    ;;
  staged)
    # All of the staged diff, not lefthook's list of staged files, which breaks
    # on some file names and then scans nothing. Added lines only, so what is
    # already in a file does not stop every later edit of it.
    diff="$(git diff --cached --no-color --no-ext-diff -U0 --diff-filter=ACMR)" || die "git diff failed"
    text="$(LC_ALL=C awk '
      /^diff --git / { hunk = 0 }
      /^@@ / { hunk = 1 }
      hunk && /^\+/ && !/leak-guard: allow/ { print substr($0, 2) }
    ' <<<"$diff")" || die "awk failed"
    ;;
  *)
    die "usage: scripts/leak-guard.sh message <file> | staged"
    ;;
esac

# grep: 0 is a match, 1 is none, anything else is an error such as a bad
# expression, which must not pass for a clean result.
status=0
hits="$(grep -niE "${patterns[@]}" <<<"$text")" || status=$?
[ "$status" -le 1 ] || die "grep exit $status (is a line of $local_patterns not a valid expression?)"
[ "$status" -eq 0 ] || exit 0

{
  echo
  if [ "$1" = message ]; then
    echo "ERROR: the commit message contains a leak-signature pattern:"
    echo "$hits"
    echo
    echo "Say what the change does in terms of this repository only."
  else
    echo "ERROR: staged lines contain a leak-signature pattern:"
    echo "$hits"
    echo
    echo "Private references and personal identifiers must not be committed. For a"
    echo "known false positive, such as vendored docs, put 'leak-guard: allow' in a"
    echo "comment on the same line."
  fi
} >&2
exit 1
