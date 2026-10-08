# remstow

A thoughtful, encrypted memory layer for working with AI.

remstow is a vault that agents read from and propose writes into, with a triage queue between agent output and the knowledge base. Not a note-taking app with an AI sidebar. Not a chat client. The substrate that sits between a sophisticated user and the multiple model clients they work with — Claude Code, Claude.ai, Cursor, ChatGPT, Hermes, anything else with MCP support.

## Self-hosting

Pre-built binaries are not yet available — the first release is in progress. See [`docs/self-hosting.md`](./docs/self-hosting.md) for what a deployment looks like and what to expect.

## MCP setup

Connect Claude Code or any MCP-compatible client to your remstow instance. Create a pairing in **Settings → MCP Pairings**, then add to `~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "remstow": {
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
cd apps/shell && bun install && cd ../..
just build-crypto-wasm
just dev-web        # the web app, at http://localhost:3007
```

`just dev-desktop` runs the desktop build instead. See
[`docs/developing.md`](./docs/developing.md) for the full contributor runbook.

```sh
just check   # cargo fmt + clippy + biome + tsc
just test    # cargo nextest + bun test
```

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the contribution workflow.

## Security

See [`SECURITY.md`](./SECURITY.md) for the disclosure process and threat model.

## License

[AGPL-3.0-or-later](./LICENSE). remstow is free software; you may redistribute and modify it under the terms of the GNU Affero General Public License.
