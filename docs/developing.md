# Developing remstow

For contributors building from source. There is no packaged release to run yet.

## Prerequisites

- **Rust** — stable toolchain (`rustup update stable`)
- **Bun** ≥ 1.1 — [bun.sh](https://bun.sh)
- **just** — `cargo install just` or your OS package manager
- **SQLite 3 CLI** — optional, useful for inspecting the database directly

## Quick start

remstow is web-first. One shell serves two builds: the web app (the main
product) and the desktop app (parked, kept building). Pick the one you are
working on.

### The web app

```sh
# 1. Install shell dependencies
cd apps/shell && bun install && cd ../..

# 2. Build the browser crypto package (once, and after changing remstow-crypto)
just build-crypto-wasm

# 3. Run the API server and the web app together
just dev-web
```

Then open <http://localhost:3007>. `just dev-web` starts `remstow-server` on
`:3011` against a throwaway database in `/tmp/remstow-web-dev`, and the shell's
dev server on `:3007`, which proxies `/api` to it so the browser sees one
origin and the session cookie works. The realtime WebSocket is the exception:
the dev server cannot proxy an upgrade, so it connects to `:3011` directly
(`VITE_REMSTOW_WS_ORIGIN`), carrying the same cookie. Frontend edits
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

### The desktop app (parked)

The desktop app is parked: kept compiling, not developed. Its CI job runs only
when the app, a crate it is built from, or the lockfile changes, plus once a
week, and `just check` and `just test` leave it out so they run without GTK.
Check it on its own when you touch something it uses:

```sh
just check-desktop   # clippy for the desktop crate
just test-desktop    # its tests, under a session bus for the keyring
```

Both need the GTK and webkit development libraries and the web dist built
first, because the desktop embeds it (`just build-crypto-wasm`, then
`bun run build` in `apps/shell`). To run it:

```sh
just dev-desktop
```

`just dev-desktop` starts the shell's dev server with `VITE_DESKTOP=true` and
launches the Tauri app against it, together, so the two halves cannot drift
apart. After editing Rust, quit the app and re-run to recompile.

`VITE_DESKTOP` is what folds the frontend onto the IPC transport instead of the
HTTP one, and decides which screens exist. It is set for you here
deliberately: a desktop window running the web bundle would *appear* to work
while testing nothing about the desktop stack.

The recipe takes a throwaway vault directory and a short idle-lock timeout so
neither has to be typed:

```sh
just dev-desktop /tmp/my-vault 5
```

### Keeping the two builds apart

`scripts/bundle-guard.sh` builds both bundles and asserts that each carries its
own wiring and none of the other's. Run it after touching anything that
branches on `VITE_DESKTOP` (`lib/platform.ts`, the transport and realtime
singletons, or a screen that only one build has).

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
just check   # cargo fmt + clippy + biome + tsc, without the desktop app
just test    # cargo nextest + vitest, without the desktop app
```

The desktop app has its own recipes, `just check-desktop` and
`just test-desktop` (see above).

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `sqlite://./data/remstow.db` | SQLite path. File is created on first run; parent directory must exist. |
| `BIND_ADDR` | `127.0.0.1:3000` | Host and port to listen on. |
| `REMSTOW_ALLOW_SEED` | _(unset)_ | Set to `1` to allow the `seed` command. Guards against accidental use on real data. |

The binary loads `.env` automatically if the file exists in the working directory.

## CLI reference

All commands: `cargo run -p remstow-cli -- <command>` during development, or `./remstow-cli <command>` from a release binary.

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

`--check` validates without applying — useful in CI.

### `seed`

Insert the dev fixture account. Requires `REMSTOW_ALLOW_SEED=1`. Idempotent.

