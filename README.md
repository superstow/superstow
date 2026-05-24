# mondview

A calm, encrypted memory layer for working with AI.

mondview is a vault that agents read from and propose writes into, with a triage queue between agent output and the knowledge base. Not a note-taking app with an AI sidebar. Not a chat client. The substrate that sits between a sophisticated user and the multiple model clients they work with — Claude Code, Claude.ai, Cursor, ChatGPT, Hermes, anything else with MCP support.

## Repository layout

```
crates/        Rust workspace (server, core, db, mcp, embeddings, billing, cli)
apps/web/      SolidStart frontend (Bun workspace)
packages/      Shared TypeScript packages
migrations/    SQL migrations
docs/          In-repo documentation
scripts/       Cross-ecosystem helpers
```

## Running locally

```sh
cp .env.example .env
cargo run -p mondview-cli -- migrate
MONDVIEW_ALLOW_SEED=1 cargo run -p mondview-cli -- seed
cd apps/web && bun install && bun run build && cd ../..
cargo run -p mondview-cli -- serve --assets apps/web/.output
```

Open `http://127.0.0.1:3000` and sign in with the dev account (`ACRN-A3F2-7B7C-4D6E-2F2C` / `correcthorsebatterystaple`).

See [`docs/running.md`](./docs/running.md) for the full runbook: env vars, CLI reference, VPS deployment, and reverse-proxy setup.

## MCP setup

Connect Claude Code or any MCP-compatible client to your running mondview instance. Create a pairing in **Settings → MCP Pairings**, then add to `~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "mondview": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": { "Authorization": "Bearer <pairing-token>" }
    }
  }
}
```

See [`docs/mcp-setup.md`](./docs/mcp-setup.md) for the full pairing guide, project-level config, and tool reference.

## Development

```sh
bun install              # install JS workspace deps
just check               # cargo fmt / clippy + biome + tsc
just test                # cargo nextest + bun test
just build               # release binary embedding the frontend
```

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the contribution workflow.

## Security

See [`SECURITY.md`](./SECURITY.md) for the disclosure process and threat model.

## License

[AGPL-3.0-or-later](./LICENSE). mondview is free software; you may redistribute and modify it under the terms of the GNU Affero General Public License.
