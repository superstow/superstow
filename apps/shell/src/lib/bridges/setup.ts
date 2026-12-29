/**
 * How to connect an agent to a bridge: a prompt any agent can act on, and one
 * command or config block for each app listed, with this server's address
 * filled in where the bridge needs it.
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
export const BRIDGE_VERSION = "0.2.3";
/** The package's page, for an app that is not listed. */
export const BRIDGE_PAGE = `https://www.npmjs.com/package/${BRIDGE_PACKAGE}`;

/** The server the bridge uses when it is given none and has none saved. */
const BRIDGE_DEFAULT_SERVER = "https://superstow.com";

export type AgentClient = "claude-code" | "claude-desktop" | "codex" | "grok-build" | "opencode";

export type ClientSetup = {
  readonly client: AgentClient;
  readonly label: string;
  /** Where the snippet goes, in a few words. */
  readonly where: string;
  readonly snippet: string;
};

export type AgentSetup = {
  /** What to paste into any agent that can run commands. */
  readonly prompt: string;
  /** The apps to pick from, for doing it by hand; the first is the default. */
  readonly clients: readonly [ClientSetup, ...ClientSetup[]];
};

const IN_A_TERMINAL = "Run in a terminal";

/** The setup for the server at `origin` (scheme and host). Where a client
 *  keeps servers per project unless told otherwise, the command says all of
 *  them: the notes are not one project's. */
export function agentSetup(origin: string): AgentSetup {
  const server = origin.replace(/\/+$/, "");
  const args = ["-y", `${BRIDGE_PACKAGE}@${BRIDGE_VERSION}`];
  if (server !== BRIDGE_DEFAULT_SERVER) args.push("--server", server);
  const command = `npx ${args.join(" ")}`;
  return {
    prompt: [
      "Add Superstow as a local (stdio) MCP server called superstow, for all my projects.",
      `Command: ${command}`,
      `About it: ${BRIDGE_PAGE}`,
      "Tell me if you need a restart to see it. Then use it once, so I can approve it.",
    ].join("\n"),
    clients: [
      {
        client: "claude-code",
        label: "Claude Code",
        where: IN_A_TERMINAL,
        snippet: `claude mcp add --scope user superstow -- ${command}`,
      },
      {
        client: "claude-desktop",
        label: "Claude Desktop",
        where:
          "In Settings, Developer, Edit Config, add this to claude_desktop_config.json, then quit and reopen Claude",
        snippet: JSON.stringify({ mcpServers: { superstow: { command: "npx", args } } }, null, 2),
      },
      {
        client: "codex",
        label: "Codex",
        where: IN_A_TERMINAL,
        snippet: `codex mcp add superstow -- ${command}`,
      },
      {
        client: "grok-build",
        label: "Grok Build",
        where: IN_A_TERMINAL,
        snippet: `grok mcp add superstow -- ${command}`,
      },
      {
        client: "opencode",
        label: "OpenCode",
        // Version 1 has no --global and refuses the line.
        where: `${IN_A_TERMINAL} (OpenCode 2)`,
        snippet: `opencode mcp add superstow --global -- ${command}`,
      },
    ],
  };
}
