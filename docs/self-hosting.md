# Self-hosting remstow

remstow is designed to be self-hosted. A single binary serves the API and the
MCP endpoint, backed by SQLite — no separate runtime or database server
required.

**What you self-host is the relay, not a web app.** remstow is local-first: your
notes are files on your own device, and the desktop app is the frontend. The
relay is the always-on service that lets your agents reach a vault while that
device is asleep. It serves an API and MCP; it has no user interface, and
nothing here will give you one in a browser.

## Status

Pre-built binaries are not yet available. The first release will be tagged once the hosted version reaches a stable baseline. When it ships, this document will cover the full installation procedure.

If you want to run the relay today, build the image from `Dockerfile.relay` at
the repo root; see [`developing.md`](./developing.md) for build-from-source
instructions.

## What the deployment looks like

A production remstow instance is:

- **One binary** — `remstow-cli serve --relay` handles the HTTP API and the MCP endpoint
- **One SQLite file** — all data lives in a single file you own and can back up with `cp`
- **A reverse proxy** — Caddy or nginx terminates TLS; the binary runs plain HTTP on localhost
- **No external services** — no Redis, no message queue, no managed database

## Configuration

All configuration is via environment variables or a `.env` file in the working directory.

| Variable | Default | Description |
|---|---|---|
| `DATABASE_URL` | `sqlite://./data/remstow.db` | Path to the SQLite database. The parent directory must exist. |
| `BIND_ADDR` | `127.0.0.1:3000` | Address the HTTP server binds to. |
| `BILLING_ENABLED` | `false` | Set to `true` to enable subscription enforcement. |
| `REMSTOW_MODEL_PATH` | _(unset)_ | Cache directory for the BGE-small embedding model (~33 MB, downloaded on first use). |

## Systemd unit

```ini
[Unit]
Description=remstow
After=network.target

[Service]
Type=simple
User=remstow
WorkingDirectory=/opt/remstow
EnvironmentFile=/opt/remstow/.env
ExecStart=/opt/remstow/remstow-cli serve
Restart=on-failure
RestartSec=5

# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/var/lib/remstow
ProtectHome=true
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
```

## Reverse proxy

The session cookie requires HTTPS (`Secure` flag). TLS should be terminated at the reverse proxy; the binary itself runs plain HTTP.

**Caddy:**

```
remstow.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

**nginx:**

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name remstow.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}
```

## Backups

The entire database is a single SQLite file. Back it up with any file-copy tool. For point-in-time consistency while the server is running:

```sh
sqlite3 /var/lib/remstow/remstow.db ".backup /path/to/backup.db"
```
