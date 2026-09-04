#!/usr/bin/env bash
# The shipped binary, booted for real, twice, against one vault.
#
# WHY THIS EXISTS SEPARATELY FROM THE ACCEPTANCE
#
# `just ui-acceptance` drives a DEBUG binary against a dev server, and cannot be
# pointed at the release build: WebKit only accepts an automation session from a
# debug build (measured 2026-09-04 -- same driver, same request, debug returns a
# session id and release fails the connection; tauri's `devtools` feature does
# not change it). So the artifact users run has never been started by any gate.
#
# That gap cost a launch. The app refused to open an existing vault, because a
# migration had been edited in place and sqlx would not touch a database whose
# recorded checksum no longer matched. Every layer was green -- 502 Rust tests,
# 1033 frontend tests, an acceptance at 33/33 -- because none of them ever ran
# the built binary, and none of them ever opened a vault a previous run had
# made.
#
# So this checks the things only the real artifact can answer: that it boots and
# stays up, that it opens a vault it created earlier, and that its webview loads
# the bundle embedded in it rather than reaching for a dev server. The bundle's
# CONTENTS are already asserted by scripts/bundle-guard.sh; what was missing was
# ever starting the thing.
#
# That last check earns its place the hard way. `cargo build --release` produces
# a binary that boots, opens a vault, publishes its MCP endpoint and passes
# every other check here -- and then shows the user "connection refused",
# because only `cargo tauri build` embeds the frontend. An earlier version of
# this script reported 8/8 on exactly that binary. A smoke that watches the
# process and never the window is one that certifies a blank screen.
#
#   Usage: scripts/ui/production-smoke.sh
#   Needs: scripts/build-desktop.sh (or cargo build --release -p mondview-desktop)
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
app="$root/target/release/mondview-desktop"
vault="$(mktemp -d -t mondview-prod-XXXXXX)"
logs="$(mktemp -d -t mondview-prod-logs-XXXXXX)"
pass=0
fail=0

cleanup() {
  # -f, not -x: the binary name is 16 characters and `pkill -x` silently
  # matches nothing past 15.
  pkill -f "$app" 2>/dev/null
  rm -rf "$vault" "$logs"
}
trap cleanup EXIT

check() { # name, condition-exit-status, detail
  if [ "$2" -eq 0 ]; then printf '  ok    %s\n' "$1"; pass=$((pass + 1))
  else printf '  FAIL  %s%s\n' "$1" "${3:+ — $3}"; fail=$((fail + 1)); fi
}

[ -x "$app" ] || {
  echo "no release binary at $app" >&2
  echo "run: scripts/build-desktop.sh" >&2
  exit 1
}

# One launch. Leaves the app running for `hold` seconds, then stops it, so a
# crash that takes a moment to arrive is still caught -- the original failure
# was a panic during the setup hook, which an immediate check would have raised
# but a naive "did it exec" check would not.
launch() { # log-file, hold-seconds
  local log="$1" hold="$2"
  MONDVIEW_VAULT_DIR="$vault" "$app" > "$log" 2>&1 &
  local pid=$!
  sleep "$hold"
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
    return 0
  fi
  wait "$pid" 2>/dev/null
  return 1
}

echo
echo "production smoke: $(basename "$app")"
echo "vault: $vault"
echo
echo "first open (fresh vault)"

launch "$logs/first.log" 8
check "the shipped binary boots and stays up" $? "$(tail -3 "$logs/first.log")"

grep -q "vault ready at" "$logs/first.log"
check "it opened a vault" $? "$(tail -3 "$logs/first.log")"

grep -q "MCP endpoint at http://127.0.0.1:" "$logs/first.log"
check "it published a loopback MCP endpoint" $? "$(grep -i mcp "$logs/first.log" | head -1)"

! grep -qiE "panicked|could not migrate" "$logs/first.log"
check "nothing panicked" $? "$(grep -iE 'panicked|could not migrate' "$logs/first.log" | head -1)"

[ -f "$vault/mondview.db" ]
check "a database was created" $?

# Does the app dial the dev-server port? A binary built with plain cargo points
# its webview at devUrl and opens this socket on launch; one built by the tauri
# bundler serves its own bundle and never touches it.
dev_dial="$logs/dev-dial"
python3 "$root/scripts/ui/watch-dev-port.py" "$dev_dial" 3006 10 &
listener=$!
sleep 1
launch "$logs/devurl.log" 7 || true
wait "$listener" 2>/dev/null
[ "$(cat "$dev_dial" 2>/dev/null)" = "quiet" ]
check "the webview loads its own bundle, not a dev server" $? \
  "dialled localhost:3006 - built with plain cargo, not the tauri bundler"


echo
echo "second open (the vault the first run made)"

# The assertion that was missing. A vault is not a scratch directory: the app
# has to open the one it made last time, and every fault in that class is
# invisible until something opens a database it did not just create.
launch "$logs/second.log" 8
check "it re-opened the vault it created" $? "$(tail -3 "$logs/second.log")"

! grep -qiE "panicked|could not migrate|previously applied but has been modified" "$logs/second.log"
check "no migration or startup failure on reopen" $? \
  "$(grep -iE 'panicked|could not migrate|modified' "$logs/second.log" | head -1)"

grep -q "MCP endpoint at http://127.0.0.1:" "$logs/second.log"
check "it published its endpoint again" $?

echo
if [ "$fail" -gt 0 ]; then
  echo "$pass/$((pass + fail)) checks passed"
  exit 1
fi
echo "$pass/$pass checks passed"
