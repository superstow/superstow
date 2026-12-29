#!/usr/bin/env bash
# Look for live credentials in the lines a commit adds, with trufflehog.
# lefthook.yml runs this before a commit. CI scans the whole history.
#
# Not `trufflehog git file://.`: that clones the repository, and in a hook the
# clone either writes over the index being committed (GIT_INDEX_FILE is set,
# and the commit comes out empty) or, without that variable, misses what
# `git commit -a` and `git commit <path>` add.
#
# Either side failing fails the commit: pipefail, and trufflehog's --fail.

set -euo pipefail

"$(dirname "$0")/staged-additions.sh" | trufflehog stdin --only-verified --fail
