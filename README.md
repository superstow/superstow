# superstow

Shared notes for you and all your AI agents, end-to-end encrypted. You choose which folders and notes agents can read, and what an agent writes waits for your review.

superstow is a web app. Notes, their titles, folder names and frontmatter are encrypted in your browser before they are uploaded, so the server cannot read them. It sees only what it needs to store and sync them: how many notes there are, their sizes and timestamps, and which ones you have shared with agents. Search runs in your browser, so your queries never reach the server either. [`SECURITY.md`](./SECURITY.md) has the full list, and the limits of what this protects against.

## Status

Pre-1.0. The hosted service is open at [superstow.com](https://superstow.com). You can also [run it yourself](#run-it) from source.

## Connect an agent

Works with Claude Code, Claude Desktop, Codex, Grok Build, OpenCode and any other agent that can run a local MCP server. Paste this into your agent:

```text
Add Superstow as a local (stdio) MCP server called superstow, for all my projects.
Command: npx -y @superstow/bridge@0.2.3
About it: https://www.npmjs.com/package/@superstow/bridge
Tell me if you need a restart to see it. Then use it once, so I can approve it.
```

Or add it yourself. For Claude Code:

```sh
claude mcp add --scope user superstow -- npx -y @superstow/bridge@0.2.3
```

The [package's page](./crates/superstow-bridge/npm/README.md) has the line for each of the others.

This runs `superstow-bridge`, a small program on your own computer that decrypts the notes you shared. You approve it once in the web app by typing a short code. It never gets the key to your private notes, and the server never calls a model.

What an agent writes arrives as a proposal for you to accept. In a place you marked trusted it lands at once instead, with paid time or on your own server. [`docs/mcp-setup.md`](./docs/mcp-setup.md) covers the tools, updates and what the bridge can and cannot do.

## Run it

You need Rust, Bun, Node.js, just and two WebAssembly tools: [`docs/developing.md`](./docs/developing.md#prerequisites) has the versions. Then:

```sh
git clone https://github.com/superstow/superstow
cd superstow
bun install
just build-crypto-wasm
just dev-web        # the web app, at http://localhost:3007
```

To keep real notes on your own server, see [Self-hosting](./docs/developing.md#self-hosting). There is no installer or container image: you build it and put it behind your own HTTPS proxy.

## Report a bug

Bug reports are welcome: please [open an issue](https://github.com/superstow/superstow/issues/new/choose). This project does not take outside pull requests. [`CONTRIBUTING.md`](./CONTRIBUTING.md) says what helps in a report, and how to build and check your own copy.

## Security

Please report vulnerabilities privately, not in a public issue: [`SECURITY.md`](./SECURITY.md) says how, and sets out the threat model.

## Licence

Copyright (C) 2026 The Superstow contributors.

The code is free software under the [AGPL-3.0-or-later](./LICENSE), and you may copy the logo files with it. That gives you no trade mark rights in the name or logo: see [`TRADEMARKS.md`](./TRADEMARKS.md).
