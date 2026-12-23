# superstow

A simple, end-to-end encrypted writing app built to work with your AI agents: private by default, shared on purpose, and what an agent writes waits for your review.

superstow is a web app. Notes, their titles, folder names and frontmatter are encrypted in your browser before they are uploaded, so the server cannot read them. It sees only what it needs to store and sync them: how many notes there are, their sizes and timestamps, and which ones you have shared with agents. Search runs in your browser, so your queries never reach the server either.

## Status

Pre-release. The web app runs from source (see Development below and [`docs/developing.md`](./docs/developing.md)); hosted sign-up is open at [superstow.com](https://superstow.com), and the bridge is on npm as `@superstow/bridge`.

## Connecting agents

Agents connect through `superstow-bridge`, a small program on your own computer that your agent's MCP client starts. Approve it once in the web app by comparing a short code; it can then read only the notes you have shared, and what it writes arrives as a proposal for you to accept, or, with paid time or on your own server, lands at once in a place you marked trusted. For a new note, the check that its place is trusted happens in the bridge and in your browser, not on the server, which cannot read paths; until your browser has confirmed such a note's level, further agent edits to it wait for review. The server never holds a key that can read your notes, and never calls a model.

See [`docs/mcp-setup.md`](./docs/mcp-setup.md) for set-up and the tools.

## Development

```sh
cd apps/shell && bun install && cd ../..
just build-crypto-wasm
just dev-web        # the web app, at http://localhost:3007
```

See [`docs/developing.md`](./docs/developing.md) for the full contributor
runbook.

```sh
just check   # cargo fmt + clippy + biome + tsc
just test    # cargo nextest + vitest
```

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for the contribution workflow.

## Security

See [`SECURITY.md`](./SECURITY.md) for the disclosure process and threat model.

## License

[AGPL-3.0-or-later](./LICENSE). superstow is free software; you may redistribute and modify it under the terms of the GNU Affero General Public License.
