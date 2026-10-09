set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

default:
    @just --list

# Run the desktop app against a desktop-flavoured dev server.
#
# The only dev entry point. VITE_DESKTOP is what folds the frontend onto the
# IPC transport, and the shell is started together with the app here so it
# cannot be forgotten: a shell served without that flag would try to talk to an
# HTTP API that no longer exists.
#
# Unlike the AppImage this is a debug build, which is the point: the proposal
# seeding command is `#[cfg(debug_assertions)]` and is genuinely absent from a
# release binary, so the review loop can only be exercised here.
#
# REMSTOW_VAULT_DIR keeps this off your real vault. REMSTOW_IDLE_MINUTES makes
# the idle lock testable without waiting the default quarter of an hour.
[doc("Run the desktop app (debug) against a desktop-flavoured dev server")]
dev-desktop vault_dir="/tmp/remstow-dev-vault" idle_minutes="1":
    #!/usr/bin/env bash
    set -euo pipefail
    # Something already on this port is the trap: the readiness check below
    # would pass against it, and the app would run whatever that is.
    if curl -sf -o /dev/null http://localhost:3006; then
        echo "Port 3006 is already serving something." >&2
        echo "Stop it first: this recipe needs its own VITE_DESKTOP=true server," >&2
        echo "and reusing another one would test the wrong bundle." >&2
        exit 1
    fi
    (cd apps/shell && VITE_DESKTOP=true PORT=3006 bun run dev) &
    WEB_PID=$!
    trap "kill $WEB_PID 2>/dev/null || true; wait $WEB_PID 2>/dev/null || true" EXIT INT TERM
    until curl -sf -o /dev/null http://localhost:3006; do sleep 0.5; done
    cd apps/desktop && \
        REMSTOW_VAULT_DIR={{vault_dir}} \
        REMSTOW_IDLE_MINUTES={{idle_minutes}} \
        cargo tauri dev

# Run the web app against a local API server.
#
# The Rust server serves the API on :3011 against a throwaway database, and the
# shell's dev server on :3007 proxies /api to it, so the browser sees one
# origin. The realtime WebSocket connects to :3011 directly (see below). Neither port is :3000, which is often taken by
# something else on a dev machine. Ctrl-C stops both. Re-run after a Rust
# change to pick it up.
[doc("Run the web app against a local API server")]
dev-web data_dir="/tmp/remstow-web-dev":
    #!/usr/bin/env bash
    set -euo pipefail
    for port in 3007 3011; do
        if curl -s -o /dev/null "http://localhost:$port"; then
            echo "Port $port is already serving something. Stop it first." >&2
            exit 1
        fi
    done
    if [ ! -f packages/crypto-wasm/pkg/remstow_crypto.js ]; then
        echo "The browser crypto package is not built. Run: just build-crypto-wasm" >&2
        exit 1
    fi
    mkdir -p {{data_dir}}
    cargo build -p remstow-server
    DATABASE_URL="sqlite://{{data_dir}}/remstow.db" BIND_ADDR=127.0.0.1:3011 \
        cargo run -p remstow-server &
    API_PID=$!
    trap "kill $API_PID 2>/dev/null || true; wait $API_PID 2>/dev/null || true" EXIT INT TERM
    # Wait for the API, but give up if it died or never came up rather than
    # spinning silently (a bad database path or a migration error exits it).
    for _ in $(seq 1 120); do
        curl -sf -o /dev/null http://127.0.0.1:3011/api/v1/health && break
        if ! kill -0 "$API_PID" 2>/dev/null; then
            echo "remstow-server exited before it was ready; see its output above." >&2
            exit 1
        fi
        sleep 0.5
    done
    curl -sf -o /dev/null http://127.0.0.1:3011/api/v1/health || {
        echo "remstow-server did not answer on :3011 within a minute." >&2
        exit 1
    }
    # The WebSocket goes straight to the API port: the dev server proxies
    # plain requests but cannot proxy a WebSocket upgrade.
    cd apps/shell && REMSTOW_API_ORIGIN=http://127.0.0.1:3011 \
        VITE_REMSTOW_WS_ORIGIN=ws://localhost:3011 PORT=3007 bun run dev

# Drive the real desktop app through WebDriver and assert the acceptance.
#
# Tauri on Linux is WebKitGTK, so browser devtools tooling cannot see it. This
# closes the one gate no unit test reaches: whether the app actually renders and
# responds. Needs `cargo install tauri-driver --locked` and the webkitgtk-6.0
# package; see the header of scripts/ui/drive.sh.
[doc("Drive the real desktop app through WebDriver and assert the acceptance")]
ui-acceptance:
    cargo build -p remstow-desktop
    scripts/ui/drive.sh

# Boot the shipped binary for real, twice, against one vault.
#
# `ui-acceptance` drives a DEBUG binary against a dev server and cannot be
# pointed at the release build: WebKit only accepts an automation session from a
# debug build. So the artifact users actually run had never been started by any
# gate, and the fault that proved it -- an app that would not open a vault it
# had made earlier -- was invisible to 502 Rust tests, 1033 frontend tests and
# an acceptance at 33/33.
#
# Needs a release binary: scripts/build-desktop.sh, which now runs this itself.
[doc("Boot the shipped binary twice against one vault")]
ui-production:
    scripts/ui/production-smoke.sh

# Run only the Rust API server (API-only, no frontend bundle).
serve-api:
    cargo run -p remstow-cli -- serve

# Build the wasm crypto package consumed by the web app. The output under
# packages/crypto-wasm (JS/wasm/.d.ts) is generated, not committed — run this
# once on a fresh clone and after any change to remstow-crypto(-wasm), before
# building or testing the web app. `--no-pack` preserves the tracked
# package.json.
build-crypto-wasm:
    wasm-pack build crates/remstow-crypto-wasm \
        --target bundler \
        --out-dir "$(pwd)/packages/crypto-wasm/pkg" \
        --out-name remstow_crypto \
        --no-pack

build:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -f apps/shell/package.json ]; then
        (cd apps/shell && bun run build)
    else
        echo "[skip] apps/shell not scaffolded yet"
    fi
    cargo build --release

# Lint everything but the parked desktop app (no GTK needed, matching CI)
check:
    #!/usr/bin/env bash
    set -euo pipefail
    cargo fmt --all --check
    cargo clippy --all-targets -- -D warnings
    if [ -d node_modules ]; then
        bun run biome ci .
    else
        echo "[skip] biome — run 'bun install' first"
    fi
    if [ -f apps/shell/tsconfig.json ]; then
        bun run tsc --noEmit -p apps/shell
    else
        echo "[skip] tsc — apps/shell/tsconfig.json absent"
    fi

# Test everything but the parked desktop app (no GTK needed, matching CI)
test:
    #!/usr/bin/env bash
    set -euo pipefail
    cargo nextest run --no-tests=pass
    if [ -d node_modules ] && [ -f apps/shell/package.json ]; then
        (cd apps/shell && bun run test)
    else
        echo "[skip] bun test — frontend not scaffolded"
    fi

# The desktop app is parked: kept compiling, not developed. Its recipes need
# the GTK and webkit dev libraries and the web dist built first, because the
# desktop embeds it: `just build-crypto-wasm && (cd apps/shell && bun run build)`.

# Lint the parked desktop app (needs GTK and the built web dist)
check-desktop:
    cargo clippy -p remstow-desktop --all-targets -- -D warnings

# Test the parked desktop app (needs GTK and the built web dist)
test-desktop:
    dbus-run-session -- cargo nextest run -p remstow-desktop --no-tests=pass

migrate *args:
    cargo run -p remstow-cli -- migrate {{ args }}

release version:
    @echo "TBC release {{ version }}: cargo build --release; cosign sign; cargo cyclonedx; git tag; git push --tags"
