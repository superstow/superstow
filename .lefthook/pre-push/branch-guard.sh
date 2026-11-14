#!/usr/bin/env bash
# lefthook runs this on every push; the guard itself is scripts/branch-guard.sh.
exec "$(git rev-parse --show-toplevel)/scripts/branch-guard.sh"
