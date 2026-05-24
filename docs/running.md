# Running mondview

## Prerequisites

- **Rust** — stable toolchain (`rustup update stable`)
- **Bun** ≥ 1.1 — [bun.sh](https://bun.sh)
- **just** — `cargo install just` or your OS package manager
- **SQLite 3 CLI** — optional, useful for inspecting the database directly

## Quick start (local dev)

```sh
# 1. Create your local config
cp .env.example .env
# Edit .env if you want a different DATABASE_URL or BIND_ADDR

# 2. Run migrations
cargo run -p mondview-cli -- migrate

# 3. Seed the dev fixture account (see "Dev credentials" below)
MONDVIEW_ALLOW_SEED=1 cargo run -p mondview-cli -- seed

# 4. Build the frontend
cd apps/web && bun install && bun run build && cd ../..

# 5. Start the server
cargo run -p mondview-cli -- serve --assets apps/web/.output

# Open http://127.0.0.1:3000
```

The server serves the SolidStart frontend at `/` and the API at `/api/v1/`.

## Dev credentials

The `seed` command inserts a fixed dev account you can sign in with immediately:

| Field | Value |
|---|---|
| Account ID | `ACRN-A3F2-7B7C-4D6E-2F2C` |
| Passphrase | `correcthorsebatterystaple` |
| Pre-loaded | 3 notes, 2 sessions, 1 MCP pairing |

These are public dev fixtures — never use them for a real deployment.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `sqlite://./data/mondview.db` | SQLite database path. Created on first run. |
| `BIND_ADDR` | `127.0.0.1:3000` | Host and port the HTTP server listens on. |
| `ASSETS_PATH` | _(unset)_ | Path to the pre-built SolidStart `.output/` directory. When unset the server runs in API-only mode. |
| `BILLING_ENABLED` | `false` | Set to `true` to enable billing enforcement (requires Phase 8 configuration). |
| `MONDVIEW_ALLOW_SEED` | _(unset)_ | Set to `1` to permit the `seed` command. Must be set explicitly — prevents accidental seeding of a live database. |
| `MONDVIEW_MODEL_PATH` | _(unset)_ | Directory where the BGE-small embedding model is cached. Defaults to a temp directory on first use. |

## CLI reference

All commands run via `cargo run -p mondview-cli -- <command>` during development, or `./mondview-cli <command>` from a release binary.

### `serve`

Start the HTTP server.

```
serve [--bind <ADDR>] [--assets <PATH>] [--db <URL>]
```

Flags override the corresponding environment variables. Example:

```sh
cargo run -p mondview-cli -- serve --bind 0.0.0.0:8080 --assets apps/web/.output
```

### `migrate`

Apply pending database migrations.

```
migrate [--check]
```

`--check` validates that all migrations are applied without making changes. Useful in CI.

### `seed`

Insert the standard dev fixture account. Requires `MONDVIEW_ALLOW_SEED=1`.

```sh
MONDVIEW_ALLOW_SEED=1 cargo run -p mondview-cli -- seed
```

Re-seeding is idempotent — it deletes and re-inserts the fixture account each time.

### `queue-stats`

Print the current embedding job queue depth (pending / indexed counts per account).

### `model-status`

Report whether the BGE-small embedding model is downloaded and ready.

## VPS / mock-prod deployment

This setup mirrors a production environment on a remote machine without enabling billing.

### 1. Build a release binary

```sh
cd apps/web && bun install && bun run build && cd ../..
cargo build --release -p mondview-cli
```

The binary is at `target/release/mondview-cli`. Copy it and `apps/web/.output/` to your VPS.

### 2. Create a database directory

```sh
mkdir -p /var/lib/mondview
```

### 3. Run migrations and seed (dev only)

```sh
DATABASE_URL=sqlite:///var/lib/mondview/mondview.db ./mondview-cli migrate
MONDVIEW_ALLOW_SEED=1 DATABASE_URL=sqlite:///var/lib/mondview/mondview.db ./mondview-cli seed
```

### 4. Systemd unit

```ini
[Unit]
Description=mondview server
After=network.target

[Service]
Type=simple
User=mondview
WorkingDirectory=/opt/mondview
Environment=DATABASE_URL=sqlite:///var/lib/mondview/mondview.db
Environment=BIND_ADDR=127.0.0.1:3000
Environment=ASSETS_PATH=/opt/mondview/output
ExecStart=/opt/mondview/mondview-cli serve
Restart=on-failure
RestartSec=5

# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/var/lib/mondview
ProtectHome=true
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
```

### 5. Reverse proxy (Caddy)

The session cookie uses `SameSite=Strict; Secure` and requires HTTPS. Configure TLS at the reverse proxy — the Rust server itself runs plain HTTP on localhost.

```
mondview.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

With nginx:

```nginx
# Map so non-WebSocket requests get Connection: close, not Connection: upgrade
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name mondview.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        # WebSocket support (required for /api/v1/ws)
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}
```

The `map` block ensures regular HTTP requests don't get a spurious `Connection: upgrade` header — only actual WebSocket upgrade requests need it.
