/**
 * How to connect an agent to a bridge, per client. One line or one block to
 * paste, with this server's address filled in.
 *
 * The bridge is started by the agent's MCP client over stdio, so every client
 * gets the same command; only where it is written differs.
 */

/** The npm package that ships the bridge's prebuilt binaries. */
export const BRIDGE_PACKAGE = "@superstow/bridge";
/**
 * The bridge version this app was built with. Pinned, so an agent's client
 * never quietly runs whatever was published last: that process holds the
 * shared key. Bumped with each release of the bridge.
 */
export const BRIDGE_VERSION = "0.1.0";
/**
 * Whether `BRIDGE_PACKAGE@BRIDGE_VERSION` is on npm yet. Until it is, every
 * snippet's `npx` fails, so the guide says how to build the bridge instead.
 * Flip with the first publish, and the from-source note goes.
 */
export const BRIDGE_PUBLISHED = false;
/** The bridge binary a source build leaves, relative to the checkout. */
export const BRIDGE_SOURCE_BINARY = "target/release/superstow-bridge";

export type AgentClient =
  | "claude-code"
  | "codex"
  | "grok-build"
  | "opencode"
  | "cursor"
  | "claude-desktop"
  | "other";

/** What kind of app it is, so a page can speak to each audience: the chat
 *  apps most people use, the coding agents developers use, or anything else
 *  that can start a local MCP server (untested by us). */
export type ClientGroup = "chat" | "coding" | "other";

export type ClientSetup = {
  readonly client: AgentClient;
  readonly label: string;
  readonly group: ClientGroup;
  /** Where the snippet goes, in a few words. */
  readonly where: string;
  readonly snippet: string;
};

function args(server: string): ReadonlyArray<string> {
  return ["-y", `${BRIDGE_PACKAGE}@${BRIDGE_VERSION}`, "--server", server];
}

const json = (value: unknown): string => JSON.stringify(value, null, 2);

/** The `mcpServers` shape Cursor and Claude Desktop share. */
function mcpServersJson(server: string): string {
  return json({ mcpServers: { superstow: { command: "npx", args: args(server) } } });
}

/** Every client's setup for the server at `origin` (scheme and host). */
export function clientSetups(origin: string): ReadonlyArray<ClientSetup> {
  const server = origin.replace(/\/+$/, "");
  const command = `npx ${args(server).join(" ")}`;
  // Claude Desktop first: it is the one most people already have.
  return [
    {
      client: "claude-desktop",
      label: "Claude Desktop",
      group: "chat",
      where: "Add to claude_desktop_config.json (Settings, Developer, Edit config)",
      snippet: mcpServersJson(server),
    },
    {
      client: "claude-code",
      label: "Claude Code",
      group: "coding",
      where: "Run in a terminal",
      snippet: `claude mcp add superstow -- ${command}`,
    },
    {
      client: "codex",
      label: "Codex",
      group: "coding",
      where: "Run in a terminal",
      snippet: `codex mcp add superstow -- ${command}`,
    },
    {
      client: "grok-build",
      label: "Grok Build",
      group: "coding",
      where: "Run in a terminal",
      snippet: `grok mcp add superstow -- ${command}`,
    },
    {
      client: "opencode",
      label: "OpenCode",
      group: "coding",
      where: "Add to ~/.config/opencode/opencode.json",
      snippet: json({
        $schema: "https://opencode.ai/config.json",
        mcp: { superstow: { type: "local", command: ["npx", ...args(server)], enabled: true } },
      }),
    },
    {
      client: "cursor",
      label: "Cursor",
      group: "coding",
      where: "Add to ~/.cursor/mcp.json",
      snippet: mcpServersJson(server),
    },
    {
      client: "other",
      label: "Other",
      group: "other",
      where:
        "Any agent that can start a local MCP server (stdio). Give it this command; most take it as a command plus a list of arguments",
      snippet: command,
    },
  ];
}
