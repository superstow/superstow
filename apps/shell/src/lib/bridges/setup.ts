/**
 * How to connect an agent to a bridge, per client. One line or one block to
 * paste, with this server's address filled in.
 *
 * The bridge is started by the agent's MCP client over stdio, so every client
 * gets the same command; only where it is written differs.
 */

/** The npm package that ships the bridge's prebuilt binaries. */
export const BRIDGE_PACKAGE = "@remstow/bridge";
/**
 * The bridge version this app was built with. Pinned, so an agent's client
 * never quietly runs whatever was published last: that process holds the
 * shared key. Bumped with each release of the bridge.
 */
export const BRIDGE_VERSION = "0.1.0";

export type AgentClient = "claude-code" | "cursor" | "claude-desktop" | "other";

export type ClientSetup = {
  readonly client: AgentClient;
  readonly label: string;
  /** Where the snippet goes, in a few words. */
  readonly where: string;
  readonly snippet: string;
};

function args(server: string): ReadonlyArray<string> {
  return ["-y", `${BRIDGE_PACKAGE}@${BRIDGE_VERSION}`, "--server", server];
}

function mcpJson(server: string): string {
  return JSON.stringify(
    { mcpServers: { remstow: { command: "npx", args: args(server) } } },
    null,
    2,
  );
}

/** Every client's setup for the server at `origin` (scheme and host). */
export function clientSetups(origin: string): ReadonlyArray<ClientSetup> {
  const server = origin.replace(/\/+$/, "");
  return [
    {
      client: "claude-code",
      label: "Claude Code",
      where: "Run in a terminal",
      snippet: `claude mcp add remstow -- npx ${args(server).join(" ")}`,
    },
    {
      client: "cursor",
      label: "Cursor",
      where: "Add to ~/.cursor/mcp.json",
      snippet: mcpJson(server),
    },
    {
      client: "claude-desktop",
      label: "Claude Desktop",
      where: "Add to claude_desktop_config.json (Settings, Developer, Edit config)",
      snippet: mcpJson(server),
    },
    {
      client: "other",
      label: "Other",
      where: "Any MCP client that starts a stdio server",
      snippet: `npx ${args(server).join(" ")}`,
    },
  ];
}
