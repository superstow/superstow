set shell := ["bash", "-eu", "-o", "pipefail", "-c"]

default:
    @just --list

dev:
    #!/usr/bin/env bash
    set -euo pipefail
    if [ -f apps/web/package.json ]; then
        (cd apps/web && bun run dev)
    else
        echo "[skip] apps/web not scaffolded yet"
    fi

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
    @echo "TBC: sqlx migrate {{ args }} — first migration lands with mondview-db"

release version:
    @echo "TBC release {{ version }}: cargo build --release; cosign sign; cargo cyclonedx; git tag; git push --tags"
