# @remstow/bridge

Serves the notes you shared in [remstow](https://github.com/dparksy/remstow) to
your AI agents over MCP, decrypting them on your own machine. It holds only the
key to the notes you shared; your private notes never reach it.

```sh
claude mcp add remstow -- npx -y @remstow/bridge --server https://your-remstow-address
```

The first time an agent uses it, it opens remstow in your browser and shows a
short code. Check the code matches and approve. See `docs/mcp-setup.md` in the
repository for Cursor, Claude Desktop and other clients.

Commands: `remstow-bridge` (MCP over stdio, the default), `connect` (approve in
the terminal), `status`, `forget`.
