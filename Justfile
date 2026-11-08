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
dev-web data_dir="/tmp/superstow-web-dev":
    #!/usr/bin/env bash
    set -euo pipefail
    for port in 3007 3011; do
        if curl -s -o /dev/null "http://localhost:$port"; then
            echo "Port $port is already serving something. Stop it first." >&2
            exit 1
        fi
    done
    if [ ! -f packages/crypto-wasm/pkg/superstow_crypto.js ]; then
        echo "The browser crypto package is not built. Run: just build-crypto-wasm" >&2
        exit 1
    fi
    mkdir -p {{data_dir}}
    cargo build -p superstow-server
    DATABASE_URL="sqlite://{{data_dir}}/superstow.db" BIND_ADDR=127.0.0.1:3011 \
        cargo run -p superstow-server &
    API_PID=$!
    trap "kill $API_PID 2>/dev/null || true; wait $API_PID 2>/dev/null || true" EXIT INT TERM
    # Wait for the API, but give up if it died or never came up rather than
    # spinning silently (a bad database path or a migration error exits it).
    for _ in $(seq 1 120); do
        curl -sf -o /dev/null http://127.0.0.1:3011/api/v1/health && break
        if ! kill -0 "$API_PID" 2>/dev/null; then
            echo "superstow-server exited before it was ready; see its output above." >&2
            exit 1
        fi
        sleep 0.5
    done
    curl -sf -o /dev/null http://127.0.0.1:3011/api/v1/health || {
        echo "superstow-server did not answer on :3011 within a minute." >&2
        exit 1
    }
    # The WebSocket goes straight to the API port: the dev server proxies
    # plain requests but cannot proxy a WebSocket upgrade.
    cd apps/shell && SUPERSTOW_API_ORIGIN=http://127.0.0.1:3011 \
        VITE_SUPERSTOW_WS_ORIGIN=ws://localhost:3011 PORT=3007 bun run dev

# Run only the Rust API server (API-only, no frontend bundle).
serve-api:
    cargo run -p superstow-cli -- serve

# Build the wasm crypto package consumed by the web app. The output under
# packages/crypto-wasm (JS/wasm/.d.ts) is generated, not committed — run this
# once on a fresh clone and after any change to superstow-crypto(-wasm), before
# building or testing the web app. `--no-pack` preserves the tracked
# package.json. The remap keeps the home folder out of the panic locations the
# wasm carries (dependency sources live under ~/.cargo), since the browser is
# served the file as is.
build-crypto-wasm:
    RUSTFLAGS="--remap-path-prefix=$HOME=~" wasm-pack build crates/superstow-crypto-wasm \
        --target bundler \
        --out-dir "$(pwd)/packages/crypto-wasm/pkg" \
        --out-name superstow_crypto \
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
    cargo run -p superstow-cli -- migrate {{ args }}

# Build a deployable release into `out`: the server as a static x86_64 musl
# binary (it runs on NixOS unpatched) and the public site's web app, laid out
# as the production box expects: `superstow-server` and `web/`.
#
# The binary is cross-built with zig (`cargo zigbuild`), which supplies the
# musl C toolchain the bundled SQLite and the TLS library need. With zig and
# cargo-zigbuild on PATH it uses those; otherwise it fetches both through nix.
# The build commit is baked in and reported by /api/v1/health, so a deploy can
# check the new build is the one answering. A release is named by its commit,
# so a dirty tree is refused unless `allow_dirty=true` (local testing only).
[doc("Build the static server binary and the public web app into release/")]
release-build out="release" allow_dirty="false":
    #!/usr/bin/env bash
    set -euo pipefail
    if [ "{{allow_dirty}}" != "true" ] && [ -n "$(git status --porcelain)" ]; then
        echo "The tree has uncommitted changes; a release is named by its commit." >&2
        exit 1
    fi
    # Always rebuilt: it is not tracked, so the clean-tree check cannot vouch
    # for it, and a stale copy would ship old browser crypto under this commit.
    just build-crypto-wasm
    if command -v cargo-zigbuild >/dev/null && command -v zig >/dev/null; then
        zigbuild=(cargo zigbuild)
    elif command -v nix >/dev/null; then
        zigbuild=(nix shell nixpkgs#zig nixpkgs#cargo-zigbuild -c cargo zigbuild)
    else
        echo "Needs zig and cargo-zigbuild on PATH, or nix to fetch them." >&2
        exit 1
    fi
    target=x86_64-unknown-linux-musl
    rustup target list --installed | grep -qx "$target" || rustup target add "$target"
    commit=$(git rev-parse HEAD)
    SUPERSTOW_BUILD_COMMIT="$commit" "${zigbuild[@]}" \
        --release --locked --target "$target" -p superstow-server
    (cd apps/shell && SUPERSTOW_PUBLIC_SITE=1 bun run build)
    rm -rf "{{out}}"
    mkdir -p "{{out}}/web"
    cp "target/$target/release/superstow-server" "{{out}}/superstow-server"
    cp -R apps/shell/.output/public/. "{{out}}/web/"
    echo "Release $commit in {{out}}/"

release version:
    @echo "TBC release {{ version }}: cargo build --release; cosign sign; cargo cyclonedx; git tag; git push --tags"
