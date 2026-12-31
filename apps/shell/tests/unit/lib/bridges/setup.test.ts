import { describe, expect, it } from "vitest";
import { type AgentClient, agentSetup, BRIDGE_VERSION, UPDATE_PROMPT } from "@/lib/bridges/setup";

describe("agentSetup", () => {
  // The trailing slash must not reach the command.
  const { prompt, clients } = agentSetup("https://notes.example/");
  const command = "npx -y superstow-bridge@0.3.1 --server https://notes.example";
  const [npx, ...args] = command.split(" ");

  it("the prompt names the local server, its whole command and the approval", () => {
    expect(prompt).toContain("local (stdio) MCP server called superstow");
    expect(prompt.split("\n")).toContain(`Command: ${command}`);
    expect(prompt).toMatch(/approve/);
  });

  // Claude Code and OpenCode add to the current project only unless told.
  it.each<[AgentClient, string]>([
    ["claude-code", `claude mcp add --scope user superstow -- ${command}`],
    ["codex", `codex mcp add superstow -- ${command}`],
    ["grok-build", `grok mcp add superstow -- ${command}`],
    ["opencode", `opencode mcp add superstow --global -- ${command}`],
  ])("%s adds the same command from a terminal, for every project", (client, line) => {
    expect(clients.find((s) => s.client === client)?.snippet).toBe(line);
  });

  it("Claude Desktop takes the same command in its config file", () => {
    const desktop = clients.find((s) => s.client === "claude-desktop");
    expect(JSON.parse(desktop?.snippet ?? "{}")).toEqual({
      mcpServers: { superstow: { command: npx, args } },
    });
  });
});

describe("agentSetup on the server the bridge uses by default", () => {
  it("leaves the address out of the prompt and every app's snippet", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const bridge = readFileSync(
      resolve(process.cwd(), "../../crates/superstow-bridge/src/main.rs"),
      "utf8",
    );
    const server = /^const DEFAULT_SERVER: &str = "(.+)";$/m.exec(bridge)?.[1] ?? "";
    const { prompt, clients } = agentSetup(server);
    for (const text of [prompt, ...clients.map((c) => c.snippet)]) {
      expect(text).toContain("superstow-bridge@");
      expect(text).not.toContain("--server");
    }
  });
});

describe("UPDATE_PROMPT", () => {
  it("names the pinned package and changes nothing else in the config", () => {
    expect(UPDATE_PROMPT).toContain(`npx -y superstow-bridge@${BRIDGE_VERSION} instead`);
    expect(UPDATE_PROMPT).toMatch(/Keep every other option.*--server and --home/);
    expect(UPDATE_PROMPT).toMatch(/do not change any other server/);
    expect(UPDATE_PROMPT).toMatch(/If you do not find it, change nothing/);
  });
});

describe("BRIDGE_VERSION", () => {
  it("is the bridge crate's version, so the app pins what the release built", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const cargo = readFileSync(
      resolve(process.cwd(), "../../crates/superstow-bridge/Cargo.toml"),
      "utf8",
    );
    expect(cargo).toMatch(new RegExp(`^version = "${BRIDGE_VERSION.replace(/\./g, "\\.")}"`, "m"));
  });
});
