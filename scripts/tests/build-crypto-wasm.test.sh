#!/usr/bin/env bash
# Tests for scripts/build-crypto-wasm.sh. Each case copies the script into a
# temp repo root (a Cargo.lock naming wasm-bindgen, an existing pkg folder)
# and runs it with stub wasm-pack and wasm-bindgen on PATH. The stubs write a
# module whose bytes the case picks, so no Rust toolchain is needed.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
failures=0

# Stubs. `--version` prints the version the script wants; otherwise each
# writes superstow_crypto_bg.wasm into its --out-dir, holding $PACK_WASM
# (wasm-pack) or $BINDGEN_WASM (wasm-bindgen), with "-bare" added when asked
# to --remove-producers-section.
mkdir -p "$WORK/bin"
stub() {
  cat > "$WORK/bin/$1" <<EOF
#!/usr/bin/env bash
if [ "\${1:-}" = --version ]; then echo "$1 $2"; exit 0; fi
suffix=
while [ \$# -gt 0 ]; do
  if [ "\$1" = --out-dir ]; then out="\$2"; fi
  if [ "\$1" = --remove-producers-section ]; then suffix=-bare; fi
  shift
done
mkdir -p "\$out"
printf '%s' "\$$3\$suffix" > "\$out/superstow_crypto_bg.wasm"
printf 'js' > "\$out/superstow_crypto.js"
EOF
  chmod +x "$WORK/bin/$1"
}
stub wasm-pack 0.15.0 PACK_WASM
stub wasm-bindgen 0.2.100 BINDGEN_WASM

# repo <name>: a root holding the script, a Cargo.lock pinning wasm-bindgen
# 0.2.100 and a pkg folder from an earlier build.
repo() {
  local dir="$WORK/$1"
  mkdir -p "$dir/scripts" "$dir/packages/crypto-wasm/pkg"
  cp "$ROOT/scripts/build-crypto-wasm.sh" "$dir/scripts/"
  printf '[[package]]\nname = "wasm-bindgen"\nversion = "0.2.100"\n' > "$dir/Cargo.lock"
  printf 'earlier' > "$dir/packages/crypto-wasm/pkg/superstow_crypto_bg.wasm"
}

# expect <pass|fail> <case> <repo> <wasm pkg should hold> <pack> <bindgen>
expect() {
  local want="$1" name="$2" dir="$WORK/$3" holds="$4" rc=0 out have
  out="$(PATH="$WORK/bin:$PATH" PACK_WASM="$5" BINDGEN_WASM="$6" \
    CARGO_TARGET_DIR="$dir/target" "$dir/scripts/build-crypto-wasm.sh" 2>&1)" || rc=$?
  have="$(cat "$dir/packages/crypto-wasm/pkg/superstow_crypto_bg.wasm" 2>/dev/null || true)"
  if { [ "$want" = pass ] && [ "$rc" -ne 0 ]; } || { [ "$want" = fail ] && [ "$rc" -eq 0 ]; } \
    || [ "$have" != "$holds" ]; then
    echo "FAIL $name (exit $rc, pkg holds \"$have\"), wanted $want with pkg holding \"$holds\":"
    echo "$out" | sed 's/^/    /'
    failures=$((failures + 1))
  else
    echo "ok   $name"
  fi
}

repo clean
expect pass "an untouched module, minus producers, replaces the earlier build" clean clean-bare clean clean

repo rewritten
expect fail "a rewritten module never reaches pkg" rewritten earlier rewritten clean

if [ "$failures" -ne 0 ]; then
  echo "$failures case(s) failed." >&2
  exit 1
fi
