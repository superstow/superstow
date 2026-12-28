#!/usr/bin/env bash
# Print the lines the commit being made adds, without the leading "+". The
# pre-commit scans read this (scripts/leak-guard.sh, scripts/secret-scan.sh).
#
# It asks git rather than take lefthook's list of staged files, which breaks on
# some file names. `git diff --cached` reads the index git names in
# GIT_INDEX_FILE, so it is right for `git commit -a` and `git commit <path>`
# too, where that is a temporary one. Binary files have no lines to print.

set -euo pipefail

git diff --cached --no-color --no-ext-diff --no-textconv -U0 | LC_ALL=C awk '
  /^diff --git / { hunk = 0 }
  /^@@ / { hunk = 1 }
  hunk && /^\+/ { print substr($0, 2) }
'
