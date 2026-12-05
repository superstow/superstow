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
# `BUILD-INFO` (commit, release image, tool versions, public-site settings)
# and `SHA256SUMS` (every file, BUILD-INFO included, sorted), so a release can
# be rebuilt and compared. `just release-sign` signs SHA256SUMS, which the box
# requires.
#
# The build runs in one pinned linux/amd64 image,
# scripts/release-image/Containerfile, here and on CI alike, so the same
# commit builds byte-for-byte the same on any machine (an Apple Silicon Mac
# runs it emulated). This machine needs only git, just and podman or docker
# (podman when both are there; RELEASE_ENGINE=docker to choose). The image is
# built on first use and reused while the Containerfile is unchanged;
# BUILD-INFO names it by that file's sha256.
#
# Only HEAD goes in, as a `git archive` streamed on stdin, never this working
# tree: no ignored node_modules, stale crypto package or uncommitted edit can
# reach a release. Nothing is mounted, every build starts clean, and it runs
# at the same fixed paths everywhere. The one input from outside git is
# apps/shell/.env.local (the operator settings), sent in beside the source and
# recorded in BUILD-INFO. The release comes back out as a tar on stdout. The
# steps inside are scripts/release-build-inner.sh.
#
# The build commit is baked in and reported by /api/v1/health, so a deploy can
# check the new build is the one answering. A dirty tree is refused, since its
# changes would not be in the release, unless `allow_dirty=true`.
[doc("Build the static server binary and the public web app into release/")]
release-build out="release" allow_dirty="false":
    #!/usr/bin/env bash
    set -euo pipefail
    if [ "{{allow_dirty}}" != "true" ] && [ -n "$(git status --porcelain)" ]; then
        echo "The tree has uncommitted changes, which a release (built from HEAD) would not include." >&2
        exit 1
    fi
    if [ ! -f apps/shell/.env.local ]; then
        echo "Needs apps/shell/.env.local, the operator settings the public site shows." >&2
        exit 1
    fi
    engine="${RELEASE_ENGINE:-}"
    if [ -z "$engine" ]; then
        if command -v podman >/dev/null; then engine=podman
        elif command -v docker >/dev/null; then engine=docker
        else echo "Needs podman or docker, to build in the release image." >&2; exit 1
        fi
    fi
    containerfile=scripts/release-image/Containerfile
    if command -v sha256sum >/dev/null; then
        image_sum="$(sha256sum "$containerfile" | cut -d' ' -f1)"
    else
        image_sum="$(shasum -a 256 "$containerfile" | cut -d' ' -f1)"
    fi
    image="superstow-release:${image_sum:0:16}"
    commit=$(git rev-parse HEAD)
    case "{{out}}" in /*) out="{{out}}" ;; *) out="$(pwd)/{{out}}" ;; esac

    "$engine" build --platform linux/amd64 --tag "$image" --file "$containerfile" scripts/release-image

    work="$(mktemp -d)"
    trap 'rm -rf "$work"' EXIT
    cp apps/shell/.env.local "$work/release-settings.env"
    # --add-file puts the settings at src/release-settings.env; the inner
    # script moves them to apps/shell/.env.local.
    git archive --format=tar --prefix=src/ --add-file="$work/release-settings.env" "$commit" \
        | "$engine" run --rm --interactive --platform linux/amd64 "$image" \
            bash -c 'mkdir -p /build && tar -xf - -C /build && exec /build/src/scripts/release-build-inner.sh "$@"' \
            release-build "$commit" "$containerfile sha256 $image_sum" \
        > "$work/release.tar"

    rm -rf "$out"
    mkdir -p "$out"
    tar -xf "$work/release.tar" -C "$out"
    if [ -n "$(find "$out" ! -type f ! -type d -print -quit)" ]; then
        echo "release holds something that is not a plain file:" >&2
        find "$out" ! -type f ! -type d >&2
        exit 1
    fi
    grep -qx "commit $commit" "$out/BUILD-INFO" || { echo "BUILD-INFO does not name $commit" >&2; exit 1; }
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
