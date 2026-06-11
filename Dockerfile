# Production image for the mondview server: one binary serving the HTTP API,
# the MCP endpoint, and the client-rendered SPA, backed by a SQLite file.
#
# Three stages: build the SPA (Bun), build the Rust binary (cargo), then a
# slim runtime carrying just the binary + the SPA bundle. The embedding
# worker is compiled in but never initialised unless `serve` is given a
# `--model-path`, so the default `serve` command pulls in no ONNX Runtime at
# runtime — embeddings are opt-in.
#
# Build context is the repo root. The data directory (SQLite) is a mounted
# volume at runtime; nothing is persisted inside the image.

# ── Stage 1: SPA bundle (SolidStart, ssr:false -> static client bundle) ──────
FROM oven/bun:1 AS web
WORKDIR /app
# Manifests first for layer caching of the dependency install.
COPY package.json bun.lock ./
COPY apps/web/package.json ./apps/web/package.json
RUN bun install --frozen-lockfile
COPY apps/web ./apps/web
# Exclude the internal /design showcase route from the production bundle.
ENV VITE_INCLUDE_DESIGN_ROUTE=false
RUN cd apps/web && bun run build
# Output: apps/web/.output/public  (index.html + hashed assets)

# ── Stage 2: Rust server binary ─────────────────────────────────────────────
FROM rust:1-bookworm AS server
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
RUN cargo build --release -p mondview-cli
# Output: /src/target/release/mondview-cli

# ── Stage 3: runtime ────────────────────────────────────────────────────────
FROM debian:bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app

COPY --from=server /src/target/release/mondview-cli /usr/local/bin/mondview
COPY --from=web /app/apps/web/.output/public /app/web

# `serve` reads these; BIND_ADDR and DATABASE_URL are overridden by the host
# (the NixOS module) so the same image works in any environment. ASSETS_PATH
# points at the SPA baked into this image.
ENV ASSETS_PATH=/app/web \
    BIND_ADDR=127.0.0.1:8091 \
    DATABASE_URL=sqlite:///data/mondview.db

# SQLite lives on a mounted volume; `serve` runs migrations on startup and
# sqlx creates the file (create_if_missing) under this directory.
VOLUME ["/data"]
EXPOSE 8091

ENTRYPOINT ["mondview"]
CMD ["serve"]
