# Developing mondview

For contributors building from source. If you want to run mondview as a user, see [`self-hosting.md`](./self-hosting.md) instead.

## Prerequisites

- **Rust** — stable toolchain (`rustup update stable`)
- **Bun** ≥ 1.1 — [bun.sh](https://bun.sh)
- **just** — `cargo install just` or your OS package manager
- **SQLite 3 CLI** — optional, useful for inspecting the database directly

## Quick start

```sh
# 1. Clone and configure
cp .env.example .env
# Edit DATABASE_URL or BIND_ADDR if the defaults conflict

# 2. Create the database directory (SQLite won't create parent dirs)
mkdir -p data

# 3. Run migrations — .env is loaded automatically
cargo run -p mondview-cli -- migrate

# 4. Seed the dev fixture account
MONDVIEW_ALLOW_SEED=1 cargo run -p mondview-cli -- seed

# 5. Install frontend dependencies
cd apps/web && bun install && cd ../..

# 6. Start both servers
just dev
```

Open `http://127.0.0.1:3001`. Sign in with the dev account — see [Dev credentials](#dev-credentials) below.

`just dev` starts the Rust API server on `:3000` and the Bun dev server on `:3001`. The dev server proxies `/api` and `/mcp` to Rust and provides hot module replacement for frontend changes. After editing Rust code, stop the session (Ctrl-C) and re-run `just dev` to recompile.

**Production-like mode** (single server, no HMR):

```sh
cd apps/web && bun run build && cd ../..
ASSETS_PATH=apps/web/.output/public cargo run -p mondview-cli -- serve
# Open http://127.0.0.1:3000
```

## Dev credentials

The `seed` command inserts a fixed dev account for local testing:

| Field | Value |
|---|---|
| Account ID | `ACRN-A3F2-7B7C-4D6E-2F2C` |
| Passphrase | `correcthorsebatterystaple` |
| Pre-loaded | 3 notes, 2 sessions, 1 MCP pairing |

These are public fixtures. Never use them against a real database.

## Running checks and tests

```sh
just check   # cargo fmt + clippy + biome + tsc
just test    # cargo nextest + bun test
```

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `sqlite://./data/mondview.db` | SQLite path. File is created on first run; parent directory must exist. |
| `BIND_ADDR` | `127.0.0.1:3000` | Host and port to listen on. |
| `ASSETS_PATH` | _(unset)_ | Path to the built frontend (`apps/web/.output/public`). When unset the server runs API-only. |
| `BILLING_ENABLED` | `false` | Enables billing enforcement. Leave false during development. |
| `MONDVIEW_ALLOW_SEED` | _(unset)_ | Set to `1` to allow the `seed` command. Guards against accidental use on real data. |
| `MONDVIEW_MODEL_PATH` | _(unset)_ | Directory for the BGE-small embedding model cache. Defaults to a temp directory. |

The binary loads `.env` automatically if the file exists in the working directory.

## CLI reference

All commands: `cargo run -p mondview-cli -- <command>` during development, or `./mondview-cli <command>` from a release binary.

### `serve`

Start the HTTP + MCP server.

```
serve [--model-path <PATH>]
```

`--model-path` overrides `MONDVIEW_MODEL_PATH`. All other configuration is via env vars or `.env`.

### `migrate`

Apply pending database migrations.

```
migrate [--check]
```

`--check` validates without applying — useful in CI.

### `seed`

Insert the dev fixture account. Requires `MONDVIEW_ALLOW_SEED=1`. Idempotent.

### `queue-stats`

Print the embedding job queue depth per account.

### `model-status`

Report whether the BGE-small model is downloaded and ready.
