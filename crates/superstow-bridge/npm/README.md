# @superstow/bridge

Serves the notes you shared in [superstow](https://github.com/superstow/superstow) to
your AI agents over MCP, decrypting them on your own machine. It holds only the
key to the notes you shared; your private notes never reach it.

```sh
claude mcp add superstow -- npx -y @superstow/bridge --server https://your-superstow-address
```

The first time an agent uses it, it opens superstow in your browser and prints
the characters to type there. Type them on that page and approve. See `docs/mcp-setup.md` in the
repository for Cursor, Claude Desktop and other clients.

Commands: `superstow-bridge` (MCP over stdio, the default), `connect` (approve in
the terminal), `status`, `forget`.
