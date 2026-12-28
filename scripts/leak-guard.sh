#!/usr/bin/env bash
# Refuse a commit that carries something private: lefthook.yml runs this over
# the commit message and over the lines a commit adds.
#
# Usage: scripts/leak-guard.sh message <commit message file>
#        scripts/leak-guard.sh staged
#
# What counts as private comes from two places:
#
#   - $LEAK_PATTERN: the general pattern, committed in lefthook.yml. Matched
#     with its case.
#   - info/leak-patterns in the repository's shared git folder
#     ($(git rev-parse --git-common-dir)/info/leak-patterns): one extended
#     regular expression per line, matched in any case. It is for the words
#     that would themselves give something away if they were listed in a public
#     file. git never commits it, every worktree reads the same one, and
#     without it only the general pattern applies, which the check says.
#
# A staged line that holds `leak-guard: allow` is skipped. A message has no such
# way out. Anything that stops the check from running fails the commit.
#
# What it does not see: what is inside binary files, the names of files and
# branches, and anything already committed. Letters outside ASCII match only in
# the case they are written in.

set -euo pipefail

die() {
  echo "ERROR: the leak-signature check could not run: $*" >&2
  exit 1
}

# The message as git will commit it. From an editor, git drops its comment
# lines and everything under the scissors line, so a branch name or a diff
# shown there is not part of it. With -m, -F or --no-edit it keeps them all;
# git says no editor was opened by giving the hook GIT_EDITOR=":". Where the
# settings change what is dropped, all of it is checked.
message_text() {
  local char
  char="$(git config core.commentString || git config core.commentChar || echo '#')"
  if [ "${GIT_EDITOR:-}" = ":" ] || [ "$char" != "#" ] || git config commit.cleanup > /dev/null; then
    cat -- "$1"
  else
    LC_ALL=C awk '/^# -+ >8 -+$/ { exit } !/^#/' "$1"
  fi
}

[ -n "${LEAK_PATTERN:-}" ] || die "LEAK_PATTERN is not set"

common="$(git rev-parse --git-common-dir)" || die "no git folder"
local_patterns="$common/info/leak-patterns"
private=()
if [ -e "$local_patterns" ] || [ -L "$local_patterns" ]; then
  { [ -f "$local_patterns" ] && [ -r "$local_patterns" ]; } || die "cannot read $local_patterns"
  # An empty expression matches every line, so blank lines are left out.
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    [ -n "${line//[[:space:]]/}" ] || continue
    private+=(-e "$line")
  done < "$local_patterns"
else
  echo "leak guard: no info/leak-patterns in the git folder, so only the general pattern is checked." >&2
fi

case "${1:-}" in
  message)
    text="$(message_text "${2:?usage: scripts/leak-guard.sh message <file>}")" || die "cannot read the message"
    ;;
  staged)
    # Added lines only, so what is already in a file does not stop every later
    # edit of it.
    text="$("$(dirname "$0")/staged-additions.sh" | LC_ALL=C awk '!/leak-guard: allow/')" \
      || die "cannot read the staged changes"
    ;;
  *)
    die "usage: scripts/leak-guard.sh message <file> | staged"
    ;;
esac

# find_in_text <grep arguments>: add the lines of $text that match to $hits. grep exits
# 0 for a match and 1 for none. Anything else is an error, such as a bad
# expression, and must not pass for a clean result. In the C locale and with
# -a, a line that is not valid UTF-8 is searched like any other.
hits=""
find_in_text() {
  local found status=0
  found="$(LC_ALL=C grep -anE "$@" <<<"$text")" || status=$?
  [ "$status" -le 1 ] || die "grep exit $status (is a line of $local_patterns not a valid expression?)"
  [ -z "$found" ] || hits+="$found"$'\n'
}
find_in_text -e "$LEAK_PATTERN"
[ "${#private[@]}" -eq 0 ] || find_in_text -i "${private[@]}"
[ -n "$hits" ] || exit 0

{
  echo
  if [ "$1" = message ]; then
    echo "ERROR: the commit message contains a leak-signature pattern:"
    echo "$hits"
    echo "Say what the change does in terms of this repository only."
  else
    echo "ERROR: staged lines contain a leak-signature pattern:"
    echo "$hits"
    echo "Private references and personal identifiers must not be committed. For a"
    echo "known false positive, such as vendored docs, put 'leak-guard: allow' in a"
    echo "comment on the same line."
  fi
} >&2
exit 1
