# Developing remstow

For contributors building from source. If you want to run remstow as a user, see [`self-hosting.md`](./self-hosting.md) instead.

## Prerequisites

- **Rust** — stable toolchain (`rustup update stable`)
- **Bun** ≥ 1.1 — [bun.sh](https://bun.sh)
- **just** — `cargo install just` or your OS package manager
- **SQLite 3 CLI** — optional, useful for inspecting the database directly

## Quick start

The desktop app is the only frontend. One command runs it:

```sh
# 1. Install shell dependencies
cd apps/shell && bun install && cd ../..

# 2. Run the desktop app against a desktop-flavoured dev server
just dev-desktop
```

That is the whole loop. `just dev-desktop` starts the shell's dev server with
`VITE_DESKTOP=true` and launches the Tauri app against it, together, so the two
halves cannot drift apart. Frontend edits hot-reload. After editing Rust, quit
the app and re-run to recompile.

`VITE_DESKTOP` is what folds the frontend onto the IPC transport. It is set for
you here deliberately: a shell built without it would try to reach an HTTP API
that no longer exists.

The recipe takes a throwaway vault directory and a short idle-lock timeout so
neither has to be typed:

```sh
just dev-desktop /tmp/my-vault 5
```

### There is no web app

remstow is local-first: your notes are files on your own disk. The browser
client was cut, and with it `just dev`, the dev-server API proxy, and the
server's bundle serving. A hosted web app is a different product -- one needing
its own hosting and filesystem-sync story -- and is deliberately out of scope.

`remstow-cli serve` still exists and still has its place, but it serves an API
and the MCP endpoint, never a user interface. Running it is only useful when
working on the relay; see [`self-hosting.md`](./self-hosting.md).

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
| `DATABASE_URL` | `sqlite://./data/remstow.db` | SQLite path. File is created on first run; parent directory must exist. |
| `BIND_ADDR` | `127.0.0.1:3000` | Host and port to listen on. |
| `BILLING_ENABLED` | `false` | Enables billing enforcement. Leave false during development. |
| `REMSTOW_ALLOW_SEED` | _(unset)_ | Set to `1` to allow the `seed` command. Guards against accidental use on real data. |
| `REMSTOW_MODEL_PATH` | _(unset)_ | Directory for the BGE-small embedding model cache. Defaults to a temp directory. |

The binary loads `.env` automatically if the file exists in the working directory.

## CLI reference

All commands: `cargo run -p remstow-cli -- <command>` during development, or `./remstow-cli <command>` from a release binary.

### `serve`

Start the API + MCP server. Add `--relay` (or `REMSTOW_RELAY=1`) for relay mode.
Serves no frontend.

```
serve [--model-path <PATH>]
```

`--model-path` overrides `REMSTOW_MODEL_PATH`. All other configuration is via env vars or `.env`.

### `migrate`

Apply pending database migrations.

```
migrate [--check]
```

`--check` validates without applying — useful in CI.

### `seed`

Insert the dev fixture account. Requires `REMSTOW_ALLOW_SEED=1`. Idempotent.

### `queue-stats`

Print the embedding job queue depth per account.

### `model-status`

Report whether the BGE-small model is downloaded and ready.
