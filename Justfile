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

# Run only the Rust API server (API-only, no frontend bundle). It reads its
# settings from the environment, not from `.env`.
serve-api:
    cargo run -p superstow-server

# Build the wasm crypto package consumed by the web app. The output under
# packages/crypto-wasm (JS/wasm/.d.ts) is generated, not committed — run this
# once on a fresh clone and after any change to superstow-crypto(-wasm), before
# building or testing the web app. It needs wasm-pack and wasm-bindgen at
# pinned versions and downloads nothing; the script says how to install them.
build-crypto-wasm:
    scripts/build-crypto-wasm.sh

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
    scripts/workflow-lint.sh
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
# as the production box expects: `superstow-server` and `web/`, plus
# `BUILD-INFO` (commit, tool versions, public-site settings) and `SHA256SUMS`
# (every file, BUILD-INFO included, sorted), so a release can be rebuilt and
# compared. `just release-sign` signs SHA256SUMS, which the box requires.
#
# It builds a fresh clone of HEAD at a fixed folder, never this working tree:
# no ignored node_modules, stale crypto package or uncommitted edit can reach
# a release, and the same commit always builds at the same path. The tools are
# pinned: bun to packageManager in package.json, node to .node-version, Rust
# to RELEASE_RUST (for releases only; development keeps its own toolchain), and
# zig and cargo-zigbuild to a nixpkgs revision. Paths under the cargo and
# rustup homes are remapped out of the binary. The one input from outside git
# is apps/shell/.env.local (the operator settings), copied in explicitly and
# recorded in BUILD-INFO.
#
# The build commit is baked in and reported by /api/v1/health, so a deploy can
# check the new build is the one answering. A dirty tree is refused, since its
# changes would not be in the release, unless `allow_dirty=true`.
[doc("Build the static server binary and the public web app into release/")]
release-build out="release" allow_dirty="false":
    #!/usr/bin/env bash
    set -euo pipefail
    RELEASE_RUST=1.98.1
    NIXPKGS=github:NixOS/nixpkgs/e62746b0b472753ef019baceab6f1e2e52014980
    BUILD_DIR=/tmp/superstow-release
    if [ "{{allow_dirty}}" != "true" ] && [ -n "$(git status --porcelain)" ]; then
        echo "The tree has uncommitted changes, which a release (built from HEAD) would not include." >&2
        exit 1
    fi
    want_bun="$(sed -n 's/.*"packageManager": *"bun@\([^"]*\)".*/\1/p' package.json)"
    want_node="$(cat .node-version)"
    if [ "$(bun --version)" != "$want_bun" ]; then
        echo "Releases are built with bun $want_bun (packageManager); this is bun $(bun --version)." >&2
        exit 1
    fi
    if [ "$(node --version)" != "v$want_node" ]; then
        echo "Releases are built with node $want_node (.node-version); this is node $(node --version)." >&2
        exit 1
    fi
    if [ ! -f apps/shell/.env.local ]; then
        echo "Needs apps/shell/.env.local, the operator settings the public site shows." >&2
        exit 1
    fi
    command -v nix >/dev/null || { echo "Needs nix, to fetch the pinned zig and cargo-zigbuild." >&2; exit 1; }
    target=x86_64-unknown-linux-musl
    rustup toolchain install "$RELEASE_RUST" --profile minimal --no-self-update \
        --target "$target" --target wasm32-unknown-unknown
    export RUSTUP_TOOLCHAIN="$RELEASE_RUST"
    export CARGO_TARGET_DIR="$BUILD_DIR/target"

    commit=$(git rev-parse HEAD)
    case "{{out}}" in /*) out="{{out}}" ;; *) out="$(pwd)/{{out}}" ;; esac
    src="$BUILD_DIR/src"
    rm -rf "$src"
    git clone --quiet --no-local "$(pwd)" "$src"
    git -C "$src" checkout --quiet --detach "$commit"
    cp apps/shell/.env.local "$src/apps/shell/.env.local"
    cd "$src"
    bun install --frozen-lockfile
    scripts/build-crypto-wasm.sh
    cargo_home="${CARGO_HOME:-$HOME/.cargo}"
    rustup_home="${RUSTUP_HOME:-$HOME/.rustup}"
    zig=(nix shell "$NIXPKGS#zig" "$NIXPKGS#cargo-zigbuild" -c)
    RUSTFLAGS="--remap-path-prefix=$cargo_home=/cargo --remap-path-prefix=$rustup_home=/rustup" \
        SUPERSTOW_BUILD_COMMIT="$commit" "${zig[@]}" cargo zigbuild \
        --release --locked --target "$target" -p superstow-server
    (cd apps/shell && SUPERSTOW_PUBLIC_SITE=1 bun run build)

    rm -rf "$out"
    mkdir -p "$out/web"
    cp "$CARGO_TARGET_DIR/$target/release/superstow-server" "$out/superstow-server"
    # -L: the brand icons are symlinks in the build output; the box refuses any.
    cp -RL apps/shell/.output/public/. "$out/web/"
    if [ -n "$(find "$out" ! -type f ! -type d -print -quit)" ]; then
        echo "release holds something that is not a plain file:" >&2
        find "$out" ! -type f ! -type d >&2
        exit 1
    fi
    {
        echo "commit $commit"
        echo "build-dir $src"
        echo "bun $(bun --version)"
        echo "node $(node --version)"
        rustc --version
        wasm-pack --version
        wasm-bindgen --version
        echo "nixpkgs $NIXPKGS"
        echo "zig $("${zig[@]}" zig version)"
        "${zig[@]}" cargo-zigbuild --version
        echo "settings (apps/shell/.env.local):"
        grep -E '^(SUPERSTOW_PUBLIC_SITE|VITE_[A-Z_]+)=' apps/shell/.env.local | sed 's/^/  /'
    } > "$out/BUILD-INFO"
    (cd "$out" && find BUILD-INFO superstow-server web -type f -print0 | LC_ALL=C sort -z \
        | xargs -0 sha256sum > SHA256SUMS)
    echo "Release $commit in $out/ (SHA256SUMS and BUILD-INFO beside it)"

# Sign `out`/SHA256SUMS as SHA256SUMS.sig with the git SSH signing key (or
# `key`), after checking it lists exactly the release's files and each one
# matches. The production box refuses an unsigned release. Compare the sums
# with an independent rebuild of the same commit first.
[doc("Sign release/SHA256SUMS with the git SSH signing key")]
release-sign out="release" key="":
    scripts/release-sign.sh "{{out}}" "{{key}}"

# Ship a release CI built from main: rebuild `commit` here, check the build
# is byte-for-byte CI's draft release, sign it, and (after a yes) publish
# the release, which deploys it to production. scripts/release-approve.sh.
[doc("Rebuild, compare, sign and publish a release CI built from main (deploys it)")]
release-approve commit key="":
    scripts/release-approve.sh "{{commit}}" "{{key}}"

release version:
    @echo "TBC release {{ version }}: cargo build --release; cosign sign; cargo cyclonedx; git tag; git push --tags"
