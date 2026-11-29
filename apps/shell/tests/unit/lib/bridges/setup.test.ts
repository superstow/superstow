import { describe, expect, it } from "vitest";
import { clientSetups } from "@/lib/bridges/setup";

describe("clientSetups", () => {
  it("fills in this server, once, without a trailing slash", () => {
    const setups = clientSetups("https://notes.example/");
    const claude = setups.find((s) => s.client === "claude-code");
    expect(claude?.snippet).toBe(
      "claude mcp add superstow -- npx -y @superstow/bridge@0.1.0 --server https://notes.example",
    );
    const cursor = setups.find((s) => s.client === "cursor");
    expect(JSON.parse(cursor?.snippet ?? "{}").mcpServers.superstow.args).toEqual([
      "-y",
      "@superstow/bridge@0.1.0",
      "--server",
      "https://notes.example",
    ]);
  });
});

describe("every client runs the same bridge command", () => {
  const server = "https://notes.example";
  const setups = clientSetups(server);
  const command = ["npx", "-y", "@superstow/bridge@0.1.0", "--server", server];

  it("Codex adds it from the terminal", () => {
    expect(setups.find((s) => s.client === "codex")?.snippet).toBe(
      `codex mcp add superstow -- ${command.join(" ")}`,
    );
  });

  it("Grok Build adds it from the terminal, the server command after --", () => {
    expect(setups.find((s) => s.client === "grok-build")?.snippet).toBe(
      `grok mcp add superstow -- ${command.join(" ")}`,
    );
  });

  it("OpenCode takes it as a local server with the command as one array", () => {
    const config = JSON.parse(setups.find((s) => s.client === "opencode")?.snippet ?? "{}");
    expect(config.mcp.superstow).toEqual({ type: "local", command, enabled: true });
  });

  it("an unlisted agent gets the bare command", () => {
    expect(setups.find((s) => s.client === "other")?.snippet).toBe(command.join(" "));
  });

  it("lists Claude Desktop first, and every client in one group", () => {
    expect(setups[0]?.client).toBe("claude-desktop");
    expect(setups.find((s) => s.client === "claude-desktop")?.group).toBe("chat");
    expect(setups.find((s) => s.client === "other")?.group).toBe("other");
  });

  it("each client appears once", () => {
    const ids = setups.map((s) => s.client);
    expect(new Set(ids).size).toBe(ids.length);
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
