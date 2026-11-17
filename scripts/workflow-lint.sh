#!/usr/bin/env bash
# Supply-chain lint for the GitHub workflows.
#
#   1. Every `uses:` names a full commit SHA (40 hex digits). A tag or a branch
#      can be moved by whoever controls the action's repository, and the next
#      run executes whatever it now points at, next to our secrets.
#   2. No `curl ... | sh`: a script fetched at run time is unpinned code.
#   3. No `${{ }}` inside a `run:` script. The expression is pasted into the
#      shell source before it runs, so a value with a quote in it becomes
#      shell. Values reach a script through `env:` instead.
#
# Usage: scripts/workflow-lint.sh [workflow dir]
#   (default: .github/workflows and the local actions in .github/actions)

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIR="${1:-$ROOT/.github/workflows}"
shopt -s nullglob
files=("$DIR"/*.yml "$DIR"/*.yaml)
if [ -z "${1:-}" ]; then
  files+=("$ROOT"/.github/actions/*/action.yml "$ROOT"/.github/actions/*/action.yaml)
fi
if [ "${#files[@]}" -eq 0 ]; then
  echo "[workflow-lint] no workflow files in $DIR" >&2
  exit 1
fi

fail=0

# Local actions (`./path`) carry no ref and are part of this repository.
unpinned="$(grep -nE '^[[:space:]-]*uses:[[:space:]]*[^.[:space:]][^[:space:]]*@' "${files[@]}" \
  | grep -vE '@[0-9a-f]{40}([[:space:]]|$)' || true)"
if [ -n "$unpinned" ]; then
  echo "ERROR: actions not pinned to a full commit SHA:" >&2
  echo "$unpinned" >&2
  fail=1
fi

# Continued lines are joined first, so a pipe on the next line is still seen.
piped="$(for f in "${files[@]}"; do
  sed -e ':a' -e '/\\$/N; s/\\\n//; ta' "$f" \
    | grep -E 'curl[^|]*\|[[:space:]]*(ba)?sh' | sed "s|^|$f: |" || true
done)"
if [ -n "$piped" ]; then
  echo "ERROR: a fetched script is piped into a shell:" >&2
  echo "$piped" >&2
  fail=1
fi

# A `run:` either holds the script on its own line or opens a block scalar
# (`|` or `>`) whose lines are indented deeper than the key.
expressions="$(awk '
  FNR == 1 { block = -1 }
  {
    match($0, /^[ ]*/); indent = RLENGTH
    if (block >= 0) {
      if ($0 ~ /^[ ]*$/ || indent > block) {
        if ($0 ~ /\$\{\{/) print FILENAME ":" FNR ":" $0
        next
      }
      block = -1
    }
    if ($0 ~ /^[ ]*(- )?run:/) {
      script = $0; sub(/^[ ]*(- )?run:[ ]*/, "", script)
      if (script ~ /^[|>]/) { block = indent; if ($0 ~ /^[ ]*- /) block += 2 }
      else if (script ~ /\$\{\{/) print FILENAME ":" FNR ":" $0
    }
  }
' "${files[@]}")"
if [ -n "$expressions" ]; then
  echo "ERROR: \${{ }} inside a run script; pass the value through env: instead:" >&2
  echo "$expressions" >&2
  fail=1
fi

if [ "$fail" -ne 0 ]; then
  exit 1
fi
echo "[workflow-lint] ok."
