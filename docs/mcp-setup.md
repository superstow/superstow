# MCP setup

mondview exposes a JSON-RPC MCP server at `POST /mcp`. Any MCP-compatible client — Claude Code, Cursor, a custom agent — can connect to it using a pairing bearer token you generate from the web UI.

## How it works

Pairing creates a one-time bearer token bound to a specific MCP client. The server stores only a hash of the token — the raw value is shown once and never again. All note content remains end-to-end encrypted: the server holds ciphertext, and the MCP client decrypts it locally using the content key it received at pairing time. The server never holds model-provider API keys and never calls models directly.

## Create a pairing

1. Sign in to mondview.
2. Go to **Settings → MCP Pairings**.
3. Click **New pairing**, give it a name (e.g. `claude-code-local`).
4. Copy the displayed bearer token — it will not be shown again.

The token has the format `<pairing_id>.<secret>`. You need the full string.

## Configure Claude Code

### Global (all projects)

Edit `~/.claude/settings.json` and add a `mcpServers` key:

```json
{
  "mcpServers": {
    "mondview": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer <your-pairing-token>"
      }
    }
  }
}
```

### Project-level

Create `.mcp.json` at the project root (the server definitions are top-level, no `mcpServers` wrapper):

```json
{
  "mondview": {
    "type": "http",
    "url": "http://127.0.0.1:3000/mcp",
    "headers": {
      "Authorization": "Bearer <your-pairing-token>"
    }
  }
}
```

Replace `<your-pairing-token>` with the token you copied. Replace `127.0.0.1:3000` with your server address if running remotely.

Restart Claude Code after saving. The `mondview` server will appear in your MCP server list.

## Available tools

### `list_notes`

Returns metadata for all notes visible to this pairing.

```
list_notes(options?: { include_deleted?: boolean })
```

Returns an array of `NoteMetadata` objects. Titles are returned as ciphertext — the MCP client decrypts them locally.

### `read_note`

Fetches and decrypts the content of a single note.

```
read_note(note_id: string, section_id?: string)
```

Returns the plaintext content of the note (or a specific section if `section_id` is provided). The decryption happens in the MCP client using the content key from the pairing.

### `propose_note`

Submits an encrypted proposal. The MCP client encrypts the proposal body under the content key before calling this tool.

```
propose_note(
  target_note_id?: string,
  body_ciphertext: string,
  nonce: string,
  associated_data: string
)
```

The proposal appears in the mondview triage queue for you to review, accept, or reject.

## Rate limits

Each pairing is limited to **60 tool calls per minute**. The rate limiter is in-memory — it resets when the server restarts and is not persisted to the database. If you're consistently hitting the limit, reduce tool call frequency or check server logs for more context.

## Revoke a pairing

Go to **Settings → MCP Pairings** and click **Revoke** next to the pairing. Revocation is immediate — all subsequent requests with that token will fail with `401`. The pairing record is retained (with credentials nulled out) for audit purposes.
