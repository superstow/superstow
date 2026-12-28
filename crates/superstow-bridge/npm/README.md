# @superstow/bridge

Lets your AI agents read the notes you shared in
[superstow](https://superstow.com) and propose changes to them, over MCP. It runs
on your own computer and decrypts the notes there. It holds only the key to what
you shared: your private notes never reach it.

## Set it up

Your agent starts the bridge itself, with this command:

```sh
npx -y @superstow/bridge@0.2.2 --server https://superstow.com
```

Where to put it:

| App | How to add it |
| --- | --- |
| Claude Code | Run `claude mcp add superstow -- npx -y @superstow/bridge@0.2.2 --server https://superstow.com` |
| Codex | Run `codex mcp add superstow -- npx -y @superstow/bridge@0.2.2 --server https://superstow.com` |
| Grok Build | Run `grok mcp add superstow -- npx -y @superstow/bridge@0.2.2 --server https://superstow.com` |
| Claude Desktop | Add the first block below to `claude_desktop_config.json` (Settings, Developer, Edit config) |
| OpenCode | Add the second block below to `~/.config/opencode/opencode.json` |

Any other agent that can run a local (stdio) MCP server works too: give it the
command above, usually as `npx` plus a list of arguments.

Claude Desktop:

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

OpenCode:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "superstow": {
      "type": "local",
      "command": ["npx", "-y", "@superstow/bridge@0.2.2", "--server", "https://superstow.com"],
      "enabled": true
    }
  }
}
```

If the file already has other entries, add `superstow` beside them. If you run
your own superstow server, use its address as `--server`.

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
