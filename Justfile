set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

default:
    @just --list

# Start both servers for local development.
# Rust API runs on :3000 (no ASSETS_PATH = API-only).
# Bun dev server runs on :3001 with HMR and proxies /api + /mcp to Rust.
# Ctrl-C kills both. Re-run after changing Rust code to pick up backend changes.
dev:
    #!/usr/bin/env bash
    set -euo pipefail
    cargo build -p mondview-cli
    ASSETS_PATH= cargo run -p mondview-cli -- serve &
    RUST_PID=$!
    trap "kill $RUST_PID 2>/dev/null || true; wait $RUST_PID 2>/dev/null || true" EXIT INT TERM
    sleep 1  # let the DB open before the first proxied request
    (cd apps/web && bun run dev)

# Run the desktop app against a desktop-flavoured dev server.
#
# Use this rather than `just dev` + `cargo tauri dev`. VITE_DESKTOP is what
# folds the frontend onto the IPC transport; without it the app loads the web
# bundle, talks to the HTTP API, and *appears to work* while testing nothing
# about the desktop stack. A false pass is worse than no test, so the two halves
# are started together here.
#
# Unlike the AppImage this is a debug build, which is the point: the proposal
# seeding command is `#[cfg(debug_assertions)]` and is genuinely absent from a
# release binary, so the review loop can only be exercised here.
#
# MONDVIEW_VAULT_DIR keeps this off your real vault. MONDVIEW_IDLE_MINUTES makes
# the idle lock testable without waiting the default quarter of an hour.
[doc("Run the desktop app (debug) against a desktop-flavoured dev server")]
dev-desktop vault_dir="/tmp/mondview-dev-vault" idle_minutes="1":
    #!/usr/bin/env bash
    set -euo pipefail
    # A web dev server already on this port is the trap: the readiness check
    # below would pass against it, and the app would silently run the web bundle.
    if curl -sf -o /dev/null http://localhost:3006; then
        echo "Port 3006 is already serving something." >&2
        echo "Stop it first: this recipe needs its own VITE_DESKTOP=true server," >&2
        echo "and reusing a web one would test the web app in a desktop window." >&2
        exit 1
    fi
    (cd apps/web && VITE_DESKTOP=true PORT=3006 bun run dev) &
    WEB_PID=$!
    trap "kill $WEB_PID 2>/dev/null || true; wait $WEB_PID 2>/dev/null || true" EXIT INT TERM
    until curl -sf -o /dev/null http://localhost:3006; do sleep 0.5; done
    cd apps/desktop && \
        MONDVIEW_VAULT_DIR={{vault_dir}} \
        MONDVIEW_IDLE_MINUTES={{idle_minutes}} \
        cargo tauri dev

# Drive the real desktop app through WebDriver and assert the acceptance.
#
# Tauri on Linux is WebKitGTK, so browser devtools tooling cannot see it. This
# closes the one gate no unit test reaches: whether the app actually renders and
# responds. Needs `cargo install tauri-driver --locked` and the webkitgtk-6.0
# package; see the header of scripts/ui/drive.sh.
[doc("Drive the real desktop app through WebDriver and assert the acceptance")]
ui-acceptance:
    cargo build -p mondview-desktop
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
    cargo run -p mondview-cli -- serve

# Build the wasm crypto package consumed by the web app. The output under
# packages/crypto-wasm (JS/wasm/.d.ts) is generated, not committed — run this
# once on a fresh clone and after any change to mondview-crypto(-wasm), before
# building or testing the web app. `--no-pack` preserves the tracked
# package.json.
build-crypto-wasm:
    wasm-pack build crates/mondview-crypto-wasm \
        --target bundler \
        --out-dir "$(pwd)/packages/crypto-wasm/pkg" \
        --out-name mondview_crypto \
        --no-pack

build:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -f apps/web/package.json ]; then
        (cd apps/web && bun run build)
    else
        echo "[skip] apps/web not scaffolded yet"
    fi
    cargo build --release

check:
    #!/usr/bin/env bash
    set -euo pipefail
    cargo fmt --check
    cargo clippy --workspace --all-targets -- -D warnings
    if [ -d node_modules ]; then
        bun run biome ci .
    else
        echo "[skip] biome — run 'bun install' first"
    fi
    if [ -f apps/web/tsconfig.json ]; then
        bun run tsc --noEmit -p apps/web
    else
        echo "[skip] tsc — apps/web/tsconfig.json absent"
    fi

test:
    #!/usr/bin/env bash
    set -euo pipefail
    cargo nextest run --workspace --no-tests=pass
    if [ -d node_modules ] && [ -f apps/web/package.json ]; then
        (cd apps/web && bun run test)
    else
        echo "[skip] bun test — frontend not scaffolded"
    fi

migrate *args:
    cargo run -p mondview-cli -- migrate {{ args }}

release version:
    @echo "TBC release {{ version }}: cargo build --release; cosign sign; cargo cyclonedx; git tag; git push --tags"
