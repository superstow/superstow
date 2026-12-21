# Developing superstow

For contributors building from source. To use superstow rather than build it, sign up at [superstow.com](https://superstow.com); the bridge is on npm as `@superstow/bridge`.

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
search therefore run in the browser too. Between page loads the key is kept
in IndexedDB, sealed under a non-extractable WebCrypto key stored beside it,
until you lock or sign out, or no tab has been used for the idle lock time. If
that time passes while the app is closed, the record stays until the app next
loads, which wipes it. In development that means:

- **A page reload within the lock time stays unlocked.** After it, the session
  cookie survives, so you are asked for the passphrase only, not the account
  number. Lock vault, sign-out and Forget this device wipe the kept key.
- **The first visit to a new screen can reload the page,** while Vite
  optimises a dependency it had not seen yet ("optimized dependencies changed.
  reloading" in the terminal). Within the lock time it opens again by itself.
  It happens once per dependency and never in a production build.

## Dev accounts

There is no fixed dev account. The first time you run `just dev-web` the
database is empty, so sign up in the web app. Sign-up needs no invite code
unless `SIGNUP_INVITE_CODE` is set. The account and its notes stay in
`/tmp/superstow-web-dev` (or the folder you pass to `just dev-web`) across runs
until you delete that folder.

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
| `PLAN_LIMITS` | unset | `on` applies the free and paid plans' limits even when the server takes no payments. Without it, plans apply only when payments are set up. |
| `SIGNUPS_PER_HOUR` | `500` | The most accounts the server creates in an hour, across everyone. Each IPv4 address or IPv6 /64 is also held to 10 attempts an hour, and each IPv6 /48 to 30. Past any of these, sign-up answers 429 with `Retry-After`. Must be a positive whole number; anything else gives the default. |

`superstow-server` reads these from its environment only. The admin CLI reads
`DATABASE_URL` the same way, and also from a `.env` file in the working
directory.

## CLI reference

All commands: `cargo run -p superstow-cli -- <command>` during development, or `./superstow-cli <command>` from a release binary.

### `migrate`

Apply pending database migrations.

```
migrate [--check]
```

`--check` opens the database read-only and lists the pending migrations without applying them. It exits 0 when the schema is current, 1 when anything is pending and 2 when the check itself fails (a missing database file, a half-applied migration, a migration edited since it ran, or one from a newer build), so a script can run it before an upgrade. It never creates a missing database file and never changes the database's contents, but on a WAL database SQLite may create the `-wal` and `-shm` files beside it, so run it as the user the server runs as.
