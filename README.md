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
