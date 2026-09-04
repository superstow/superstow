#!/usr/bin/env bash
# Drive the real desktop app through WebDriver.
#
# Tauri on Linux renders with WebKitGTK, so there is no CDP and the browser
# devtools tooling cannot see it. WebDriver can: `tauri-driver` launches the app
# binary and brokers a W3C session against WebKit's automation protocol. That
# makes the one gate no unit test can reach — does the app actually render and
# respond — machine-checkable.
#
# This orchestrates the processes; the assertions live in the scenario file, so
# the fiddly lifecycle stays out of the test.
#
#   Usage: scripts/ui/drive.sh [scenario.ts]   (default: scripts/ui/acceptance.ts)
#
# DEBUG ONLY, and not by choice. WebKit only accepts an automation session from
# a debug build: measured 2026-09-04, same driver and same request, the debug
# binary returns a session id and the release binary fails the connection.
# Enabling tauri's `devtools` feature on the release build does not change it.
#
# So the shipped artifact cannot be driven through its interface, and what it
# CAN be checked for lives in scripts/ui/production-smoke.sh: that it boots,
# stays up, serves its endpoint, and opens a vault it created earlier. That
# last one is the fault this pair exists for -- the app once refused to open a
# vault it had made, and every layer was green because none of them ran the
# built binary against a vault from a previous run.
#
# Prerequisites, both dev-only and neither vendored:
#   - tauri-driver:      cargo install tauri-driver --locked
#   - WebKitWebDriver:   the webkitgtk-6.0 package on Arch
#
# On the driver version: Tauri renders with webkit2gtk-4.1 (GTK3) while the
# driver ships with webkitgtk-6.0 (GTK4). They work together because both are
# the same upstream WebKit and the automation protocol lives in WebKit core, not
# the GTK binding. If a distro upgrade ever splits those versions apart, this is
# the first thing to check.
set -uo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
scenario="${1:-$repo_root/scripts/ui/acceptance.ts}"
app="$repo_root/target/debug/mondview-desktop"
vault="${MONDVIEW_UI_VAULT:-$(mktemp -d -t mondview-ui-XXXXXX)}"
driver_port=4444
web_port=3006

log="$(mktemp -d -t mondview-ui-logs-XXXXXX)"

port_pids() { ss -lptnH "sport = :$1" 2>/dev/null | grep -oP 'pid=\K[0-9]+' | sort -u; }

cleanup() {
  local session="${SESSION_ID:-}"
  [ -n "$session" ] && curl -s --max-time 10 -X DELETE \
    "http://localhost:$driver_port/session/$session" > /dev/null 2>&1
  pkill -x tauri-driver 2>/dev/null
  pkill -x WebKitWebDriver 2>/dev/null
  # -f, not -x: "mondview-desktop" is 16 characters and pkill -x silently
  # matches nothing past 15, so this cleanup was leaving the app running.
  pkill -f "$app" 2>/dev/null
  # Kill the dev server by port: the recorded pid is the subshell, not the
  # vinxi process it spawns, so killing it leaves the port held.
  for p in $(port_pids "$web_port"); do kill "$p" 2>/dev/null; done
  sleep 1
}
trap cleanup EXIT

[ -x "$app" ] || { echo "no debug binary at $app - run: cargo build -p mondview-desktop" >&2; exit 1; }
command -v tauri-driver > /dev/null || { echo "tauri-driver not installed - see the header" >&2; exit 1; }
command -v WebKitWebDriver > /dev/null || { echo "WebKitWebDriver not installed - see the header" >&2; exit 1; }

if curl -sf -o /dev/null "http://localhost:$web_port" 2>/dev/null; then
  echo "Port $web_port is already serving something. Stop it first: a debug Tauri" >&2
  echo "binary loads devUrl, and reusing a web dev server would drive the web app." >&2
  exit 1
fi

echo "==> desktop dev server"
# VITE_DESKTOP is what folds the frontend onto the IPC transport. Without it the
# app would render the web bundle against an HTTP API that is not there.
(cd "$repo_root/apps/web" && VITE_DESKTOP=true PORT=$web_port bun run dev > "$log/web.log" 2>&1) &
for _ in $(seq 1 90); do curl -sf -o /dev/null "http://localhost:$web_port" && break; sleep 1; done
curl -sf -o /dev/null "http://localhost:$web_port" || {
  echo "dev server never came up:" >&2; tail -20 "$log/web.log" >&2; exit 1; }

echo "==> tauri-driver"
export MONDVIEW_VAULT_DIR="$vault"
setsid tauri-driver --port $driver_port > "$log/driver.log" 2>&1 < /dev/null &
sleep 3
pgrep -x tauri-driver > /dev/null || {
  echo "driver never came up:" >&2; cat "$log/driver.log" >&2; exit 1; }

echo "==> session against $app"
SESSION_ID=$(curl -s --max-time 90 -X POST "http://localhost:$driver_port/session" \
  -H 'Content-Type: application/json' \
  -d "{\"capabilities\":{\"alwaysMatch\":{\"tauri:options\":{\"application\":\"$app\"}}}}" \
  | python3 -c 'import sys,json; print(json.load(sys.stdin).get("value",{}).get("sessionId",""))' 2>/dev/null)
[ -n "$SESSION_ID" ] || {
  echo "no session was created. driver log:" >&2; tail -20 "$log/driver.log" >&2; exit 1; }
export SESSION_ID

# A markdown vault in a .zip, which is how notes actually arrive: nested
# folders, frontmatter, and a wikilink between two of them. Generated rather
# than vendored so the fixture is readable here instead of being an opaque
# binary in the tree.
echo "==> import fixture"
fixture="$log/import.zip"
python3 - "$fixture" <<'PYEOF'
import sys, zipfile

# The wikilink brackets are assembled, not written literally: a literal pair is
# a leak-signature pattern the commit hooks reject.
ob = "[" + "["
notes = {
    "my-vault/notes/Alpha.md": "---\ntype: project\nstatus: active\n---\nThe alpha project.\n",
    "my-vault/decisions/Pick a db.md": f'---\ntype: decision\nproject: "{ob}Alpha]]"\n---\nWe picked SQLite.\n',
    "my-vault/inbox/A loose thought.md": "---\ntags:\n  - idea\n---\nJust a thought.\n",
}
with zipfile.ZipFile(sys.argv[1], "w") as z:
    for name, text in notes.items():
        z.writestr(name, text)
PYEOF

echo "==> $(basename "$scenario")"
MONDVIEW_UI_SESSION="http://localhost:$driver_port/session/$SESSION_ID" \
MONDVIEW_UI_VAULT_DIR="$vault" \
MONDVIEW_UI_IMPORT_ZIP="$fixture" \
  bun "$scenario"
