#!/usr/bin/env bash
# Tests for scripts/lockfile-guard.sh. Each case builds a one-package
# workspace in a temp folder (its bun.lock resolved from the registry) and runs
# the guard on it. Needs the npm registry and its advisory service; the guard
# runs strict, so an outage fails a case instead of passing it.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
GUARD="$ROOT/scripts/lockfile-guard.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

# workspace <name> <package> <exact version>: a folder holding package.json
# and a bun.lock that pins the one dependency.
workspace() {
  local dir="$WORK/$1"
  mkdir -p "$dir"
  printf '{ "name": "fixture-%s", "private": true, "dependencies": { "%s": "%s" } }\n' \
    "$1" "$2" "$3" > "$dir/package.json"
  (cd "$dir" && bun install --lockfile-only --silent > /dev/null)
  : > "$dir/exceptions.txt"
}

# expect <pass|fail> <case> <workspace> <expected output fragment> [env...]
expect() {
  local want="$1" name="$2" dir="$WORK/$3" fragment="$4" rc=0 out
  shift 4
  out="$(env LOCKFILE_GUARD_REQUIRE_AUDIT=1 LOCKFILE_GUARD_EXCEPTIONS="$dir/exceptions.txt" \
    "$@" "$GUARD" "$dir/bun.lock" 2>&1)" || rc=$?
  if { [ "$want" = pass ] && [ "$rc" -ne 0 ]; } || { [ "$want" = fail ] && [ "$rc" -eq 0 ]; } \
    || [[ "$out" != *"$fragment"* ]]; then
    echo "FAIL $name (exit $rc), wanted $want with \"$fragment\":"
    echo "$out" | sed 's/^/    /'
    failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

# seroval 1.6.8 carries two moderate advisories.
workspace moderate seroval 1.6.8
expect fail "a moderate advisory blocks" moderate "GHSA-f86p-h4j2-7qgj"

# The same advisories, both recorded as exceptions, pass. Exceptions are also
# checked against the registry's latest release; a curl that cannot connect
# keeps that check (which only warns then) out of these cases.
mkdir -p "$WORK/offline"
printf '#!/bin/sh\nexit 7\n' > "$WORK/offline/curl"
chmod +x "$WORK/offline/curl"
workspace moderate-accepted seroval 1.6.8
printf '%s\n' "GHSA-f86p-h4j2-7qgj seroval 1.6.8 test" "GHSA-9wx9-5pv9-3349 seroval 1.6.8 test" \
  > "$WORK/moderate-accepted/exceptions.txt"
expect pass "a recorded exception lets its advisory through" moderate-accepted "[lockfile-guard] ok." \
  PATH="$WORK/offline:$PATH"

# is-number 7.0.0 has no advisories.
workspace clean is-number 7.0.0
expect pass "a clean lockfile passes" clean "[lockfile-guard] ok."

workspace stale is-number 7.0.0
echo "GHSA-vfj7-8cjw-p6xm braces 3.0.3 no longer reported" > "$WORK/stale/exceptions.txt"
expect fail "an exception nothing reports is stale" stale "stale exception" \
  PATH="$WORK/offline:$PATH"

# A bun whose audit gives no answer stands in for an advisory-service outage.
mkdir -p "$WORK/silent-bun"
printf '#!/bin/sh\nexit 1\n' > "$WORK/silent-bun/bun"
chmod +x "$WORK/silent-bun/bun"
expect fail "an unanswered audit fails when strict" clean "NOT checked" \
  PATH="$WORK/silent-bun:$PATH" LOCKFILE_GUARD_AUDIT_ATTEMPTS=1
expect pass "an unanswered audit only warns otherwise" clean "advisories UNCHECKED" \
  PATH="$WORK/silent-bun:$PATH" LOCKFILE_GUARD_AUDIT_ATTEMPTS=1 LOCKFILE_GUARD_REQUIRE_AUDIT=0

if [ "$failures" -ne 0 ]; then
  echo "$failures lockfile-guard test(s) failed." >&2
  exit 1
fi
echo "lockfile-guard tests passed."
