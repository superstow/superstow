# remstow

A calm, end-to-end encrypted writing app built to work with your AI agents: private by default, shared on purpose, and what an agent writes waits for your review.

remstow is a web app. Notes, their titles, folder names and frontmatter are encrypted in your browser before they are uploaded, so the server cannot read them. It sees only what it needs to store and sync them: how many notes there are, their sizes and timestamps, and which ones you have shared with agents. Search runs in your browser, so your queries never reach the server either.

## Status

Pre-release. The web app runs from source (see Development below and [`docs/developing.md`](./docs/developing.md)); there are no hosted accounts or pre-built binaries yet.

## Connecting agents

Not available in the web app yet. Agents will connect through `remstow-bridge`, a small program you run yourself: it can read only the notes you have shared, serves them to your agent over MCP, and sends anything the agent writes back as a proposal for you to accept or reject. The server never holds a key that can read your notes, and never calls a model.

See [`docs/mcp-setup.md`](./docs/mcp-setup.md) for the current state, including the paused desktop app, which serves MCP locally today.

## Development

```sh
cd apps/shell && bun install && cd ../..
just build-crypto-wasm
just dev-web        # the web app, at http://localhost:3007
```

The desktop app is parked: it is kept compiling and its tests run in CI when
something it is built from changes, but it is not being developed. `just
dev-desktop` still runs it. See [`docs/developing.md`](./docs/developing.md)
for the full contributor runbook.

```sh
just check   # cargo fmt + clippy + biome + tsc, without the desktop app
just test    # cargo nextest + vitest, without the desktop app
```

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the contribution workflow.

## Security

See [`SECURITY.md`](./SECURITY.md) for the disclosure process and threat model.

## License

[AGPL-3.0-or-later](./LICENSE). remstow is free software; you may redistribute and modify it under the terms of the GNU Affero General Public License.
