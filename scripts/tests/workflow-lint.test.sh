#!/usr/bin/env bash
# Tests for scripts/workflow-lint.sh: each rule fails a workflow that breaks
# it, a clean workflow passes, and the repository's own workflows pass. Also
# checks that Rust advisory ignores live only in deny.toml, the config of the
# one advisory check that CI and the hooks run.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LINT="$ROOT/scripts/workflow-lint.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

# expect <pass|fail> <name> <expected stderr fragment> : workflow text on stdin
expect() {
  local want="$1" name="$2" fragment="$3" dir="$WORK/$2"
  mkdir -p "$dir"
  cat > "$dir/w.yml"
  local rc=0 out
  out="$("$LINT" "$dir" 2>&1)" || rc=$?
  if { [ "$want" = pass ] && [ "$rc" -ne 0 ]; } || { [ "$want" = fail ] && [ "$rc" -eq 0 ]; } \
    || [[ "$out" != *"$fragment"* ]]; then
    echo "FAIL $name (exit $rc):"
    echo "$out" | sed 's/^/    /'
    failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

SHA=0123456789abcdef0123456789abcdef01234567

expect pass clean "ok." <<YML
jobs:
  a:
    steps:
      - uses: actions/checkout@$SHA # v4.4.0
      - uses: ./local-action
      - name: build
        env:
          VERSION: \${{ inputs.version }}
        run: |
          echo "\$VERSION"
      - run: echo done
        if: \${{ github.ref_type == 'tag' }}
YML

expect fail tag "not pinned" <<'YML'
jobs:
  a:
    steps:
      - uses: actions/checkout@v4
YML

expect fail branch "not pinned" <<'YML'
jobs:
  a:
    steps:
      - name: rust
        uses: dtolnay/rust-toolchain@stable
YML

expect fail short-sha "not pinned" <<'YML'
jobs:
  a:
    steps:
      - uses: actions/checkout@11d5960
YML

expect fail curl-sh "piped into a shell" <<'YML'
jobs:
  a:
    steps:
      - run: curl -sSfL https://example.com/install.sh | sh -s -- -b /usr/local/bin
YML

expect fail curl-bash-continued "piped into a shell" <<'YML'
jobs:
  a:
    steps:
      - run: |
          curl -sSfL https://example.com/install.sh |bash
YML

expect fail curl-sh-next-line "piped into a shell" <<'YML'
jobs:
  a:
    steps:
      - name: install
        run: |
          curl -sSfL https://example.com/install.sh \
            | sh -s -- -b /usr/local/bin
YML

expect fail inline-expression "inside a run script" <<'YML'
jobs:
  a:
    steps:
      - run: echo "${{ inputs.version }}"
YML

expect fail block-expression "inside a run script" <<'YML'
jobs:
  a:
    steps:
      - name: v
        run: |
          if true; then
            echo "version=${{ steps.v.outputs.version }}" >> "$GITHUB_OUTPUT"
          fi
YML

expect fail list-block-expression "inside a run script" <<'YML'
jobs:
  a:
    steps:
      - run: >
          cargo build --target ${{ matrix.target }}
YML

if "$LINT" > "$WORK/repo.out" 2>&1; then
  echo "ok   repository workflows"
else
  echo "FAIL repository workflows:"
  sed 's/^/    /' "$WORK/repo.out"
  failures=$((failures + 1))
fi

# Another tool's ignore list (a .cargo/audit.toml, say) is read by nothing and
# drifts away from the list that does apply.
stray="$(git -C "$ROOT" grep -l 'RUSTSEC-[0-9]' -- ':!deny.toml' || true)"
if [ -z "$stray" ]; then
  echo "ok   advisory ignores only in deny.toml"
else
  echo "FAIL advisory ignores only in deny.toml, also found in:"
  echo "$stray" | sed 's/^/    /'
  failures=$((failures + 1))
fi

if [ "$failures" -ne 0 ]; then
  echo "$failures workflow-lint test(s) failed." >&2
  exit 1
fi
echo "workflow-lint tests passed."
