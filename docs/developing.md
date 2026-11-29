# Developing superstow

For contributors building from source. There is no packaged release to run yet.

## Prerequisites

- **Rust** — stable toolchain (`rustup update stable`)
- **Bun** ≥ 1.1 — [bun.sh](https://bun.sh)
- **just** — `cargo install just` or your OS package manager
- **SQLite 3 CLI** — optional, useful for inspecting the database directly

## Quick start

```sh
# 1. Install shell dependencies
cd apps/shell && bun install && cd ../..

# 2. Build the browser crypto package (once, and after changing superstow-crypto)
just build-crypto-wasm

# 3. Run the API server and the web app together
just dev-web
```

Then open <http://localhost:3007>. `just dev-web` starts `superstow-server` on
`:3011` against a throwaway database in `/tmp/superstow-web-dev`, and the shell's
dev server on `:3007`, which proxies `/api` to it so the browser sees one
origin and the session cookie works. The realtime WebSocket is the exception:
the dev server cannot proxy an upgrade, so it connects to `:3011` directly
(`VITE_SUPERSTOW_WS_ORIGIN`), carrying the same cookie. Frontend edits
hot-reload; after editing Rust, stop and re-run.

The web app seals every note body, path, frontmatter block and folder name in
the browser before it is sent, so the server never sees them. Folder moves and
search therefore run in the browser too. The key lives in the tab's memory,
which has two visible effects in development:

- **A page reload locks the vault.** The session cookie survives, so you are
  asked for the passphrase only, not the account number.
- **The first visit to a new screen can reload the page,** while Vite
  optimises a dependency it had not seen yet ("optimized dependencies changed.
  reloading" in the terminal). That relocks the vault. It happens once per
  dependency and never in a production build.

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
just test    # cargo nextest + vitest
```

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `sqlite://./data/superstow.db` | SQLite path. File is created on first run; parent directory must exist. |
| `BIND_ADDR` | `127.0.0.1:3000` | Host and port to listen on. |
| `SUPERSTOW_ALLOW_SEED` | _(unset)_ | Set to `1` to allow the `seed` command. Guards against accidental use on real data. |

The binary loads `.env` automatically if the file exists in the working directory.

## CLI reference

All commands: `cargo run -p superstow-cli -- <command>` during development, or `./superstow-cli <command>` from a release binary.

### `serve`

Start the HTTP API server. It serves no frontend and no MCP endpoint.

```
serve
```

All configuration is via env vars or `.env`.

### `migrate`

Apply pending database migrations.

```
migrate [--check]
```

`--check` opens the database read-only and lists the pending migrations without applying them. It exits 0 when the schema is current, 1 when anything is pending and 2 when the check itself fails (a missing database file, a half-applied migration, a migration edited since it ran, or one from a newer build), so a script can run it before an upgrade. It never creates a missing database file and never changes the database's contents, but on a WAL database SQLite may create the `-wal` and `-shm` files beside it, so run it as the user the server runs as.

### `seed`

Insert the dev fixture account. Requires `SUPERSTOW_ALLOW_SEED=1`. Idempotent.

