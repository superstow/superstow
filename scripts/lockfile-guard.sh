#!/usr/bin/env bash
# Supply-chain guard for bun.lock.
#
# Two checks, both cheap enough to run on every commit that touches the
# lockfile:
#
#   1. Policy: reject non-registry sources. Every dependency should resolve
#      via the npm registry. Git refs, tarball URLs, filesystem paths, and
#      github: shorthand are common smuggling vectors and never legitimate
#      in this repo. This is a hard repo policy — no vulnerability database
#      will flag it, so we enforce it locally.
#
#   2. Known vulnerabilities: delegate to `bun audit`, which queries the
#      npm registry's GHSA-backed audit endpoint. Auto-updates with no
#      hand-curated denylist to maintain. Moderate, high and critical
#      advisories block unless scripts/audit-exceptions.txt records them; low
#      ones are reported by `bun audit` but do not block.
#
# Check 1 is offline and always decides. Check 2 depends on a third-party
# service that is not reliably up: the advisories endpoint answers 503 often
# enough to hit in a single sitting, and `bun audit` exits 1 for that exactly
# as it does for a real finding. Trusting the exit code alone made an outage
# indistinguishable from a vulnerability, so a push was refused with a message
# saying advisories had been found when none had. Two rules follow from that:
#
#   - "could not ask" and "asked, and there are advisories" are separated, and
#     on a dev machine only the second one blocks. An unreachable advisory
#     service is not evidence of a vulnerability, and a gate that blocks on
#     someone else's downtime teaches people to pass --no-verify, which costs
#     more than it protects. CI sets LOCKFILE_GUARD_REQUIRE_AUDIT=1, where an
#     unchecked run fails: nobody reads a warning in a green CI log.
#   - The unchecked case is loud. A silent skip would read as a clean bill of
#     health, which is the one thing it must never be mistaken for.
#
# Exits non-zero on a policy breach or a real advisory so lefthook can block
# the commit / push.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOCK="${1:-$ROOT/bun.lock}"
REQUIRE_AUDIT="${LOCKFILE_GUARD_REQUIRE_AUDIT:-0}"

if [ ! -f "$LOCK" ]; then
  echo "[lockfile-guard] no lockfile at $LOCK — nothing to scan."
  exit 0
fi

fail=0

# 1. Policy: non-registry sources.
#
# Bun's text lockfile stores registry resolutions as plain semver strings and
# embeds full URLs only for non-registry sources, so any URL scheme or
# git-ref prefix on a value line is a flag.
if grep -nE '"(git\+|github:|git:|file:|http:|https://[^"]*\.tgz)' "$LOCK" >&2; then
  echo "" >&2
  echo "ERROR: bun.lock contains non-registry dependency sources." >&2
  echo "Every dependency must resolve through the npm registry. Replace" >&2
  echo "the offending entry with a published version before re-running." >&2
  fail=1
fi

# 2. Known CVEs via bun audit.
#
# Runs in the lockfile's folder (the repository root in the normal commit
# path, so it uses the staged lockfile).
#
# Whether the audit ran is decided by whether a parseable `--json` answer came
# back, not by bun's exit code or the wording of an error, so a change to bun's
# error text cannot silently turn an outage back into a false accusation. The
# verdict is then read from that answer, which lists every advisory whatever
# its level. A healthy call takes seconds; a degraded-but-working one has been
# measured at two minutes, hence the ceiling.
AUDIT_DIR="$(cd "$(dirname "$LOCK")" && pwd)"
AUDIT_TIMEOUT="${LOCKFILE_GUARD_AUDIT_TIMEOUT:-150}"

# Reviewed exceptions (scripts/audit-exceptions.txt). Each one lets its
# advisory through, and each one is re-checked twice. Against the registry:
# once a version newer than the recorded one is published, the exception has
# outlived its review and the guard fails until the package is bumped (or the
# entry re-reviewed). Against the audit: an exception for an advisory the
# audit no longer reports is stale and fails until its line is deleted. A
# registry that does not answer leaves the exception in force, loudly.
EXCEPTIONS="${LOCKFILE_GUARD_EXCEPTIONS:-$ROOT/scripts/audit-exceptions.txt}"
if [ -f "$EXCEPTIONS" ]; then
  while read -r advisory pkg version _; do
    case "$advisory" in ''|'#'*) continue ;; esac
    latest="$(curl -fsS --max-time 10 "https://registry.npmjs.org/$pkg/latest" 2>/dev/null \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])' 2>/dev/null || true)"
    if [ -z "$latest" ]; then
      echo "[lockfile-guard] WARNING: could not ask the registry whether $pkg has" >&2
      echo "                 moved past $version; exception $advisory still applied." >&2
    elif [ "$latest" != "$version" ] \
      && [ "$(printf '%s\n%s\n' "$version" "$latest" | sort -V | tail -n1)" = "$latest" ]; then
      echo "" >&2
      echo "ERROR: $pkg $latest is published, newer than the $version that the" >&2
      echo "exception for $advisory was reviewed against. Bump $pkg (a root" >&2
      echo "override if it is transitive) and delete the line from" >&2
      echo "scripts/audit-exceptions.txt, or review the entry again and record" >&2
      echo "$latest in it." >&2
      fail=1
    fi
  done < "$EXCEPTIONS"
fi
AUDIT_ATTEMPTS="${LOCKFILE_GUARD_AUDIT_ATTEMPTS:-2}"

audit_ran=0
audit_out=""

for attempt in $(seq 1 "$AUDIT_ATTEMPTS"); do
  set +e
  audit_out="$( cd "$AUDIT_DIR" && timeout "$AUDIT_TIMEOUT" bun audit --json 2>/dev/null )"
  set -e

  # A parseable body means the service answered, whatever the verdict. An empty
  # body, a timeout (124), or anything else non-JSON means it did not.
  if [ -n "$audit_out" ] && printf '%s' "$audit_out" | python3 -c 'import json,sys; json.load(sys.stdin)' 2>/dev/null; then
    audit_ran=1
    break
  fi

  if [ "$attempt" -lt "$AUDIT_ATTEMPTS" ]; then
    echo "[lockfile-guard] no answer from the advisory service; retrying." >&2
    sleep 5
  fi
done

# The answer maps each package to its advisories. Prints what blocks, one per
# line: an advisory at moderate or above that no exception records, or an
# exception whose advisory is no longer reported.
JUDGE='
import json, sys
accepted = set()
try:
    with open(sys.argv[1]) as f:
        for line in f:
            fields = line.split()
            if fields and not fields[0].startswith("#"):
                accepted.add(fields[0])
except FileNotFoundError:
    pass
reported = set()
for pkg, advisories in json.load(sys.stdin).items():
    for a in advisories:
        advisory = a.get("url", "").rstrip("/").rsplit("/", 1)[-1]
        reported.add(advisory)
        if a.get("severity") in ("moderate", "high", "critical") and advisory not in accepted:
            print("  %s: %s %s %s" % (pkg, a.get("severity"), advisory, a.get("title")))
for advisory in sorted(accepted - reported):
    print(f"  stale exception: {advisory} is no longer reported; delete its line")
'

if [ "$audit_ran" -eq 1 ]; then
  findings="$(printf '%s' "$audit_out" | python3 -c "$JUDGE" "$EXCEPTIONS")"
  if [ -n "$findings" ]; then
    echo "" >&2
    echo "ERROR: bun audit reported advisories at moderate or above that no" >&2
    echo "exception records, or an exception has gone stale. Bump the affected" >&2
    echo "packages (a root override if transitive), or record a reviewed" >&2
    echo "exception in scripts/audit-exceptions.txt. Run 'bun audit' for the" >&2
    echo "readable report." >&2
    printf '%s\n' "$findings" >&2
    fail=1
  fi
else
  echo "" >&2
  echo "########################################################" >&2
  echo "# WARNING: dependencies were NOT checked for advisories." >&2
  echo "#" >&2
  echo "# The npm advisory endpoint gave no usable answer in" >&2
  echo "# ${AUDIT_ATTEMPTS} attempts (ceiling ${AUDIT_TIMEOUT}s each). This is" >&2
  echo "# NOT a clean result -- nothing was checked. Re-run" >&2
  echo "# 'bun audit' once it is reachable." >&2
  echo "########################################################" >&2
  if [ "$REQUIRE_AUDIT" = "1" ]; then
    echo "[lockfile-guard] LOCKFILE_GUARD_REQUIRE_AUDIT=1: an unchecked run fails." >&2
    fail=1
  fi
fi

if [ "$fail" -ne 0 ]; then
  echo "" >&2
  echo "[lockfile-guard] supply-chain check failed." >&2
  exit 1
fi

# The wording carries the distinction: a run that could not reach the advisory
# service has not cleared anything, and must not report as though it had.
if [ "$audit_ran" -eq 1 ]; then
  echo "[lockfile-guard] ok."
else
  echo "[lockfile-guard] lockfile policy ok; advisories UNCHECKED."
fi
