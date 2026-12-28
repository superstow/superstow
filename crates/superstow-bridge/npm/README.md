# @superstow/bridge

Lets your AI agents read the notes you shared in
[superstow](https://superstow.com) and propose changes to them, over MCP. It runs
on your own computer and decrypts the notes there. It holds only the key to what
you shared: your private notes never reach it.

## Set it up

Ask your agent to do it. Paste this into any agent that can run commands:

```text
Add Superstow as a local (stdio) MCP server called superstow, for all my projects. Its command is: npx -y @superstow/bridge@0.2.2 --server https://superstow.com
Tell me if you need a restart to see it. Then use it once, so I can approve it.
```

Or add it yourself. Your agent starts the bridge, with this command:

```sh
npx -y @superstow/bridge@0.2.2 --server https://superstow.com
```

| App | Where it goes |
| --- | --- |
| Claude Code | Run `claude mcp add --scope user superstow -- npx -y @superstow/bridge@0.2.2 --server https://superstow.com` |
| Codex | Run `codex mcp add superstow -- npx -y @superstow/bridge@0.2.2 --server https://superstow.com` |
| Grok Build | Run `grok mcp add superstow -- npx -y @superstow/bridge@0.2.2 --server https://superstow.com` |
| OpenCode | Run `opencode mcp add superstow --global -- npx -y @superstow/bridge@0.2.2 --server https://superstow.com` |
| Claude Desktop | In Settings, Developer, Edit Config, add the block below to `claude_desktop_config.json`, then quit and reopen Claude |

```json
{
  "mcpServers": {
    "superstow": {
      "command": "npx",
      "args": ["-y", "@superstow/bridge@0.2.2", "--server", "https://superstow.com"]
    }
  }
}
```

If that file already has other servers, add `superstow` beside them. Any other
agent that can run a local (stdio) MCP server should work too: give it the
command above, usually as `npx` plus a list of arguments. If you run your own
superstow server, use its address as `--server`.

**Keep the exact version.** The bridge holds the key to your shared notes, so it
should change only when you say so. To update, change the number and restart the
agent.

## Approve it

Restart the agent and ask it to use superstow. A superstow page opens in your
browser, and the agent shows five characters to type there. Sign in, type them,
check the page and approve. Only the person whose notes they are can do this
step. If you did not start a bridge, close the page.

Then share a folder or a note in superstow (right-click it, **Agent access**).
Until you do, the agent has nothing to read.

## Commands

`npx -y @superstow/bridge@0.2.2 <command>`:

- no command: serve MCP over stdio, as an agent runs it
- `connect`: approve the bridge from a terminal
- `status`: show where it points and where it keeps its key
- `forget`: delete that key

## Platforms

Needs Node.js 18 or later. There are prebuilt binaries for Linux (x64 and
arm64), macOS on Apple silicon and Windows (x64). Elsewhere, build it from
source: `cargo build --release -p superstow-bridge`.

[More about the bridge](https://github.com/superstow/superstow/blob/main/docs/mcp-setup.md),
[Security](https://github.com/superstow/superstow/blob/main/SECURITY.md),
[Source](https://github.com/superstow/superstow), AGPL-3.0-or-later
