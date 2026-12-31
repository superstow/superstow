# Connecting agents (MCP)

superstow speaks the Model Context Protocol (MCP), so Claude Code, Claude
Desktop, Codex, Grok Build, OpenCode and any other agent that can run a local
MCP server can read the notes you have shared and propose changes for you to
review.

The folder check for a new note happens in the bridge and in your browser,
not on the server: the server cannot read paths, so it files the note at the
level the bridge claims. Until your browser has confirmed that level, any
further agent edit to the note waits for review.

## The web app: superstow-bridge

Agents reach the web app through `superstow-bridge`, a small program that runs on
your own computer. Your agent's MCP client starts it, so there is nothing to
keep running.

### Connect an agent

1. Ask your agent to set it up. Paste this into any agent that can run
   commands:

   ```text
   Add Superstow as a local (stdio) MCP server called superstow, for all my projects.
   Command: npx -y superstow-bridge@0.3.1
   About it: https://www.npmjs.com/package/superstow-bridge
   Tell me if you need a restart to see it. Then use it once, so I can approve it.
   ```

   Or add it yourself, with the line for your app, in a terminal:

   ```sh
   # Claude Code
   claude mcp add --scope user superstow -- npx -y superstow-bridge@0.3.1
   # Codex
   codex mcp add superstow -- npx -y superstow-bridge@0.3.1
   # Grok Build
   grok mcp add superstow -- npx -y superstow-bridge@0.3.1
   # OpenCode
   opencode mcp add superstow --global -- npx -y superstow-bridge@0.3.1
   ```

   Claude Desktop takes it as a config entry instead. In **Settings**,
   **Developer**, **Edit Config**, add this to `claude_desktop_config.json`, then
   quit and reopen Claude:

   ```json
   {
     "mcpServers": {
       "superstow": {
         "command": "npx",
         "args": ["-y", "superstow-bridge@0.3.1"]
       }
     }
   }
   ```

   Any other agent that can run a local (stdio) MCP server should work: give it
   the command that starts with `npx`, usually as `npx` plus a list of arguments.

   It needs Node.js 18 or later. The bridge connects to
   `https://superstow.com`. If you run your own server, add `--server` and its
   address to the end of the command, here and below. The bridge remembers that
   address: to move back, add `--server https://superstow.com`. In the web app,
   **Settings**, **Agents** has the same prompt and lines with your server's
   address filled in.
2. The first time the agent uses superstow, the bridge opens your browser on
   **Approve a bridge** and prints an address to open and the characters to
   type there. Type them, check the page, then approve. If you did not start a
   bridge yourself, close the page: anyone can send a link, and someone who
   also tells you what to type could get you to approve their bridge.

   If an agent runs `superstow-bridge connect` for you, it sees the characters
   to type and a local `http://127.0.0.1` address, but not the full approval
   address: that is shown only in a terminal, because whoever holds it and the
   characters can approve the bridge onto their own account. Open the local
   address in a browser on the same computer, while `connect` runs, and it takes
   you to the approval page. Or run `superstow-bridge connect` in your own
   terminal to see the full address.

   After you disconnect a bridge in the web app, restart the agent (or run
   `superstow-bridge connect`) to approve it again. A bridge still running
   when you disconnect it does not ask on its own.
3. Ask the agent again. It can now read what you shared.

One bridge serves one computer: every app you connect there uses the same
bridge, so the free plan's one bridge covers them all. An app that runs as
another user, in a sandbox that gives it another home directory (Flatpak,
Snap, some app containers), or in WSL or Docker gets a bridge of its own,
unless you point it at the same folder with `--home` or
`SUPERSTOW_BRIDGE_HOME`; one started with another `--home` or `--server` is a
bridge of its own too.

You can also build the bridge from source:
`cargo build --release -p superstow-bridge`, then use
`target/release/superstow-bridge --server https://superstow.com` as the
command.

### Updating the bridge

The connect line pins an exact version (`superstow-bridge@0.3.1`), on
purpose: the bridge holds your shared key, so it never changes under you
without your say. That also means it never updates by itself.

When a newer bridge is out, you are told in four places:

- **The bell** in the top bar says which bridges used in the last 30 days are
  out of date (it names up to three), until you update them or dismiss it. It
  has a prompt to copy.
- **A notification**, once for each new version, on devices where you turned
  notifications on.
- **Settings**, **Agents**, **Bridges** shows, under each older bridge, its
  version and the one available.
- **The agent** is told once each time it starts, ahead of its first answer
  from superstow, with the step that fits how the bridge was installed.

To update:

- **Ask the agent:** choose **Copy update prompt** under the bell or in
  Settings, paste it into the agent, then restart the agent.
- **Installed with npx:** in the agent's MCP config, change
  `superstow-bridge@<old>` to `superstow-bridge@<new>`, then restart the
  agent.
- **Built from source:** pull the latest source, run
  `cargo build --release -p superstow-bridge`, then restart the agent.

The bridge keeps its connection across the update; there is nothing to
approve again. If you run your own Superstow server and it has not been
updated yet, you will not see the notice.

### What the bridge can and cannot do

- **It reads only what you share.** Mark a folder or a note **Shared** or
  **Trusted** (right-click it, **Agent access**). Those notes are sealed under a
  separate shared key; the bridge holds that key, never the one for your
  private notes.
- **What it writes is a proposal** in **To review**, unless it is a note or
  folder you marked **Trusted** and you have paid time or run your own server:
  then a new note lands at once, and so does an edit if nobody changed the note
  since the agent read it. You can undo an edit from **Review history**, the
  button beside the bell, for up to 30 days, unless the note's text, its sharing
  or your shared key has changed since. It lists the newest 200 proposals
  accepted or discarded, so an older one cannot be undone from there. A note's
  own History restores earlier versions; it has no Undo. A new note that lands
  can be deleted instead.
  If it has the same name as a private note of yours, both are kept, yours stays
  private, and **To review** tells you; the agent is not told.
- **It can ask to move or rename a note**, only to a place you share with agents.
  Every move waits in **To review**, trusted folders included: you see where the
  note would go, how many links follow it and what happens to its access, and can
  send it somewhere else instead. When you accept it, your browser moves the note,
  never the bridge or the server, and rewrites the links to it in your other
  notes, private ones included. You can undo it only from the notice shown just
  after.
- **It never deletes.**
- **Disconnecting a bridge rotates the shared key.** Your shared notes move to
  a new key, wrapped only for the bridges you still have, so with an honest
  server the disconnected one cannot read anything written after.
  [SECURITY.md](../SECURITY.md#what-the-server-can-do-and-what-we-accept) says
  what a dishonest server could help it read. Until the browser has moved them,
  the server refuses proposals from the bridges you kept. The agent is told so,
  and to ask you to open Superstow and unlock it, which finishes the move; if it
  does not, save any shared note there. While the agent keeps running, the
  bridge does not ask to be approved again: run `superstow-bridge connect` if you
  want it back. The next time the agent starts, it opens a page asking again. If
  you do not want it back, ignore that page and remove the bridge from the
  agent's settings.
- **The server cannot read your notes or what agents write.** It relays sealed
  keys and sealed notes.
  The code you compare is computed from the bridge's own key on both sides, so
  a server that tried to slip in a key of its own would show a different code.

### Tools

| Tool | Does |
|---|---|
| `list_folders` | The folders you shared, one level at a time, optionally below a folder: each one's level (trusted or shared), how many shared notes it holds and how many shared folders sit below it. Private folders are never listed. Paged with a `next_cursor` like `list_notes` |
| `list_notes` | Paths and ids of the notes you shared, optionally under a folder, a page at a time: a reply that was cut off says so and ends with a `next_cursor` for the next page |
| `read_note` | One note's body and frontmatter, by id or path |
| `search_notes` | Searches the shared notes, on your machine; a search that stopped at its limit says so and ends with a `next_cursor` to search on from |
| `propose_note` | A new note at a path. One in a private folder is turned away, and so is one at the top level or in a folder with no level when Root proposals, under Settings, Agent access, is set to Block |
| `propose_edit` | A replacement body for a note, naming the snapshot it read, and optionally its new frontmatter. Only the frontmatter keys the agent changed are applied, and never one you changed after the agent read the note: on a trusted note such an edit waits for your review instead of landing at once |
| `propose_move` | From bridge 0.3.0. A new path for a note, folder and title: a rename is a move within its folder. It names the snapshot it read and says why in a line. One to a private folder, to a place no level covers, to a path a shared note already has, or to one holding `[`, `]`, `#`, `\|` or `^` is turned away |

### Where it keeps its key

The bridge keeps its private key and token in one file readable only by you:
`~/.config/superstow-bridge/state.json` on Linux,
`~/Library/Application Support/superstow-bridge/state.json` on macOS, and
`%APPDATA%\superstow-bridge\state.json` on Windows (or `$SUPERSTOW_BRIDGE_HOME`).
`superstow-bridge status` shows where it points; `superstow-bridge forget` deletes
it. An agent already running goes on using the bridge until you also
disconnect it in the web app, under Settings, Bridges, or restart the agent.
To move a bridge to another account of yours, run `superstow-bridge forget`
and connect it again: only the account it first connected to can approve it.
If you deleted that account there is usually nothing to run: restart the agent
if it was running when you deleted it, then approve the bridge once from your
new account. It uses the next account to approve it, and its first answer to
the agent names that account. A bridge that never connected on a version that
remembers its own id (any after 0.2.3) cannot be sure the account is gone: run
`forget`, restart the agent, and then approve it. If you keep the bridge's
file somewhere else with `--home`, give `forget` the same `--home`.
Stop running agents before `forget`: one saving at that moment can put the
file straight back.
