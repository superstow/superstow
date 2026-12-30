/**
 * How to connect an agent to a bridge: a prompt any agent can act on, and one
 * command or config block for each app listed, with this server's address
 * filled in where the bridge needs it.
 *
 * The bridge is started by the agent's MCP client over stdio, so every client
 * gets the same command; only where it is written differs.
 */

/** The public npm package that ships the bridge's prebuilt binaries. */
export const BRIDGE_PACKAGE = "superstow-bridge";
/**
 * The bridge version this app was built with. Pinned, so an agent's client
 * never quietly runs whatever was published last: that process holds the
 * shared key. Bumped with each release of the bridge.
 */
export const BRIDGE_VERSION = "0.3.0";
/** The package's page, for an app that is not listed. */
export const BRIDGE_PAGE = `https://www.npmjs.com/package/${BRIDGE_PACKAGE}`;

/** What to paste into an agent whose bridge is older than this app's. It names
 *  no server: the agent's config has it already, and keeps it. */
export const UPDATE_PROMPT = [
  `Update Superstow's local (stdio) MCP server to version ${BRIDGE_VERSION}.`,
  "In your own MCP config, find the server that runs Superstow's bridge. It is usually called superstow. If you do not find it, change nothing and tell me.",
  `Change its package to ${BRIDGE_PACKAGE}@${BRIDGE_VERSION}. If it runs another package or a local file, make it run npx -y ${BRIDGE_PACKAGE}@${BRIDGE_VERSION} instead.`,
  "Keep every other option and environment variable it has, such as --server and --home, and do not change any other server.",
  `About it: ${BRIDGE_PAGE}`,
  "If you cannot change it yourself, tell me which file to open and exactly what to change.",
  "Then tell me how to restart you, so the new version is used.",
].join("\n");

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
