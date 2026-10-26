set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

default:
    @just --list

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
    (cd apps/shell && bun run build)
    cargo build --release

# Lint everything (matching CI)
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

# Test everything (matching CI)
test:
    #!/usr/bin/env bash
    set -euo pipefail
    cargo nextest run --no-tests=pass
    if [ -d node_modules ] && [ -f apps/shell/package.json ]; then
        (cd apps/shell && bun run test)
    else
        echo "[skip] bun test — frontend not scaffolded"
    fi

migrate *args:
    cargo run -p remstow-cli -- migrate {{ args }}

release version:
    @echo "TBC release {{ version }}: cargo build --release; cosign sign; cargo cyclonedx; git tag; git push --tags"
