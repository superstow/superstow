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

# Run only the Rust API server (API-only, no frontend bundle).
serve-api:
    cargo run -p mondview-cli -- serve

# Rebuild the wasm crypto package consumed by the web app. Run after any
# change to mondview-crypto or mondview-crypto-wasm; the output under
# packages/crypto-wasm is committed so the web app builds without wasm-pack.
build-crypto-wasm:
    wasm-pack build crates/mondview-crypto-wasm \
        --target bundler \
        --out-dir "$(pwd)/packages/crypto-wasm" \
        --out-name mondview_crypto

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
