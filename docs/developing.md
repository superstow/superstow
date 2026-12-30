# Developing superstow

For contributors building from source. To use superstow rather than build it, sign up at [superstow.com](https://superstow.com); the bridge is on npm as `superstow-bridge`.

## Prerequisites

To build and run it:

- **Rust** 1.88 or later, from [rustup](https://rustup.rs), with the WebAssembly
  target: `rustup target add wasm32-unknown-unknown`
- **A C compiler**, for the bundled SQLite: Xcode's command line tools on macOS,
  `build-essential` or the like on Linux
- **Bun** 1.3.13, the version `package.json` pins: [bun.sh](https://bun.sh)
- **Node.js** 24, the version in `.node-version`: the web app's build tool runs
  on it
- **just**: `cargo install just`, or your system's package manager
- **wasm-pack** and **wasm-bindgen**, at exactly the versions the build pins.
  `scripts/build-crypto-wasm.sh --print-versions` prints them, and
  `just build-crypto-wasm` prints the `cargo install` line for one that is
  missing or at another version

To run the tests, also:

- **cargo-nextest**: `cargo install --locked cargo-nextest`

To commit, also the tools the git hooks call:

- **[lefthook](https://lefthook.dev)**, which runs the hooks: `lefthook install`
  once per clone
- **taplo**, **trufflehog**, **semgrep** and **cargo-deny**

The SQLite 3 command line is optional, for looking inside the database.

## Quick start

```sh
git clone https://github.com/superstow/superstow
cd superstow

# 1. Install the web app's dependencies
bun install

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
| `PLAN_LIMITS` | unset | `on` applies the free and paid plans' limits, the daily limit on bytes saved included, even when the server takes no payments. Without it, plans apply only when payments are set up. |
| `SIGNUPS_PER_HOUR` | `500` | The most accounts the server creates in an hour, across everyone. Each IPv4 address or IPv6 /64 is also held to 10 attempts an hour, and each IPv6 /48 to 30. Past any of these, sign-up answers 429 with `Retry-After`. Must be a positive whole number; anything else gives the default. |
| `SIGNUP_INVITE_CODE` | unset | When set, sign-up asks for this code. Unset, anyone who can reach the server can sign up. |

[`.env.example`](../.env.example) lists every variable, with the rest: how long sessions
and trashed notes last, notifications and payments.

`superstow-server` reads these from its environment only. The admin CLI reads
`DATABASE_URL` the same way, and also from a `.env` file in the working
directory.

## Self-hosting

You can run superstow on your own server from source. There is no installer,
container image or ready-made proxy configuration yet, so this is for someone
who already runs web services. With no payment provider set up, the server
applies no plan limits.

1. Install the tools under [Prerequisites](#prerequisites), then run
   `bun install`, `just build-crypto-wasm` and `just build`. That leaves:
   - `target/release/superstow-server`, the API server
   - `apps/shell/.output/public/`, the web app, as static files
2. Run `superstow-server` with `DATABASE_URL` pointing at a file in a folder
   only its own user can read, and `BIND_ADDR` on a loopback address. It creates
   the database and applies migrations when it starts. Set `SIGNUP_INVITE_CODE`
   unless anyone may sign up.
3. Put a reverse proxy in front, with everything on one HTTPS address:
   - `/api/` goes to `superstow-server`, WebSocket upgrades included.
   - Every other path is a file from `apps/shell/.output/public/`. For a folder,
     that is the `index.html` in it: `/pricing` is `pricing/index.html`.
   - `/notes/<id>` and `/reviewing/edit/<id>` have no file of their own: answer
     them with the top `index.html`.
   - Answer anything else with the top `index.html` too, which shows a "not
     found" page, and the status 404. A plain 200 also works, but search engines
     may then list addresses that do not exist.
   - The proxy must replace any `X-Forwarded-For` a visitor sends with the
     visitor's real address (Caddy does by default). The rate limits rely on it.
   - Send these two headers with every response:

     ```text
     Content-Security-Policy: frame-ancestors 'none'
     Strict-Transport-Security: max-age=31536000
     ```

     The first stops another site showing the app inside its own page. Put
     nothing else in it: the page carries the rest of its policy itself, made
     for that build, and a browser applies both. The second keeps browsers on
     HTTPS for a year, so send it only once HTTPS works.

   HTTPS is needed: the session cookie is marked `Secure`, and browsers offer
   the encryption the app uses only on a secure page.
4. Connect agents with your own address as the bridge's `--server`.

The public pages, such as the privacy page, state your details only if you give
them when you build. Put the settings in `apps/shell/.env.local`;
`apps/shell/src/lib/site/config.ts` lists them all. The ones about contacts:

| Setting | What it sets | Unset |
|---|---|---|
| `VITE_SUPPORT_EMAIL` | Where support questions go | No support address is shown |
| `VITE_HELLO_URL` | The about page's "write in" link | The link is left out |
| `VITE_SECURITY_URL` | Where to report a vulnerability | The advisory form of the repository in `VITE_SOURCE_URL`, which is Superstow's own unless you set it |

If you run changed code, set `VITE_SOURCE_URL` to its repository: the AGPL has
you offer your users that source.

Back up the SQLite database: it is the only copy of the notes. It runs in WAL
mode, so recent writes can be in a second file beside it, and copying only the
`.db` file can lose them. Do one of these instead:

- While the server runs: `sqlite3 superstow.db ".backup 'superstow-backup.db'"`.
- Stop the server, then copy `superstow.db` together with `superstow.db-wal` and
  `superstow.db-shm`, if they are there.

To update, pull, repeat step 1 and restart the server.

## CLI reference

All commands: `cargo run -p superstow-cli -- <command>` during development, or `target/release/superstow-cli <command>` after `just build`.

### `migrate`

Apply pending database migrations.

```
migrate [--check]
```

`--check` opens the database read-only and lists the pending migrations without applying them. It exits 0 when the schema is current, 1 when anything is pending and 2 when the check itself fails (a missing database file, a half-applied migration, a migration edited since it ran, or one from a newer build), so a script can run it before an upgrade. It never creates a missing database file and never changes the database's contents, but on a WAL database SQLite may create the `-wal` and `-shm` files beside it, so run it as the user the server runs as.
