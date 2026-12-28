import { describe, expect, it } from "vitest";
import { type AgentClient, agentSetup } from "@/lib/bridges/setup";

describe("agentSetup", () => {
  // The trailing slash must not reach the command.
  const { prompt, clients } = agentSetup("https://notes.example/");
  const command = "npx -y @superstow/bridge@0.2.2 --server https://notes.example";
  const [npx, ...args] = command.split(" ");

  it("the prompt names the local server, its whole command and the approval", () => {
    expect(prompt).toContain("local (stdio) MCP server called superstow");
    expect(prompt.split("\n")[0]).toMatch(new RegExp(`: ${command.replace(/[.]/g, "\\.")}$`));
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

describe("BRIDGE_VERSION", () => {
  it("is the bridge crate's version, so the app pins what the release built", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const { BRIDGE_VERSION } = await import("@/lib/bridges/setup");
    const cargo = readFileSync(
      resolve(process.cwd(), "../../crates/superstow-bridge/Cargo.toml"),
      "utf8",
    );
    expect(cargo).toMatch(new RegExp(`^version = "${BRIDGE_VERSION.replace(/\./g, "\\.")}"`, "m"));
  });
});
