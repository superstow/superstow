/**
 * How to connect an agent to a bridge, per client. One line or one block to
 * paste, with this server's address filled in.
 *
 * The bridge is started by the agent's MCP client over stdio, so every client
 * gets the same command; only where it is written differs.
 */

/** The public npm package that ships the bridge's prebuilt binaries. */
export const BRIDGE_PACKAGE = "@superstow/bridge";
/**
 * The bridge version this app was built with. Pinned, so an agent's client
 * never quietly runs whatever was published last: that process holds the
 * shared key. Bumped with each release of the bridge.
 */
export const BRIDGE_VERSION = "0.2.2";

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
  /** What happens once the snippet is in: where the approval page opens, and
   *  where the five characters to type on it appear. */
  readonly next: string;
};

/** The step after the snippet. The bridge runs under the app, which shows the
 *  person none of its output, so the app itself shows the five characters. */
function nextStep(start: string, app: string): string {
  return `${start} and ask it to use Superstow. A Superstow page opens in your browser, and ${app} shows you five characters to type there.`;
}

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
      next: nextStep("Restart Claude Desktop", "Claude"),
    },
    {
      client: "claude-code",
      label: "Claude Code",
      group: "coding",
      where: "Run in a terminal",
      snippet: `claude mcp add superstow -- ${command}`,
      next: nextStep("Start Claude Code", "Claude Code"),
    },
    {
      client: "codex",
      label: "Codex",
      group: "coding",
      where: "Run in a terminal",
      snippet: `codex mcp add superstow -- ${command}`,
      next: nextStep("Start Codex", "Codex"),
    },
    {
      client: "grok-build",
      label: "Grok Build",
      group: "coding",
      where: "Run in a terminal",
      snippet: `grok mcp add superstow -- ${command}`,
      next: nextStep("Start Grok Build", "Grok Build"),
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
      next: nextStep("Start OpenCode", "OpenCode"),
    },
    {
      client: "cursor",
      label: "Cursor",
      group: "coding",
      where: "Add to ~/.cursor/mcp.json",
      snippet: mcpServersJson(server),
      next: nextStep("Restart Cursor", "Cursor"),
    },
    {
      client: "other",
      label: "Other",
      group: "other",
      where:
        "Any agent that can start a local MCP server (stdio). Give it this command; most take it as a command plus a list of arguments",
      snippet: command,
      next: nextStep("Start your agent", "your agent"),
    },
  ];
}
