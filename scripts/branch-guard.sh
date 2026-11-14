#!/usr/bin/env bash
# Pre-push guard for the two long-lived branches, standing in for GitHub's
# branch protection, which a private repository on GitHub Free doesn't get.
#
#   main     takes no pushes at all: it changes only by merging a pull request
#            from develop on GitHub.
#   develop  takes fast-forward pushes only: no force push, no deletion.
#
# Reads git's pre-push lines on stdin:
#   <local ref> <local sha> <remote ref> <remote sha>
# Bypass deliberately with `git push --no-verify` (or LEFTHOOK=0).
set -euo pipefail

ZERO=0000000000000000000000000000000000000000
fail=0

while read -r _local_ref local_sha remote_ref remote_sha; do
  [ -n "${remote_ref:-}" ] || continue
  case "$remote_ref" in
    refs/heads/main)
      echo "branch-guard: refusing a push to main. Merge a pull request from develop instead." >&2
      fail=1
      ;;
    refs/heads/develop)
      if [ "$local_sha" = "$ZERO" ]; then
        echo "branch-guard: refusing to delete develop." >&2
        fail=1
      elif [ "$remote_sha" != "$ZERO" ]; then
        if ! git cat-file -e "$remote_sha^{commit}" 2>/dev/null; then
          echo "branch-guard: develop on the remote has commits you don't have. Fetch and rebase first." >&2
          fail=1
        elif ! git merge-base --is-ancestor "$remote_sha" "$local_sha"; then
          echo "branch-guard: refusing a force push to develop." >&2
          fail=1
        fi
      fi
      ;;
  esac
done

exit "$fail"
