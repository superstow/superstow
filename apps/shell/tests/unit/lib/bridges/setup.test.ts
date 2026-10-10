import { describe, expect, it } from "vitest";
import { clientSetups } from "@/lib/bridges/setup";

describe("clientSetups", () => {
  it("fills in this server, once, without a trailing slash", () => {
    const setups = clientSetups("https://notes.example/");
    const claude = setups.find((s) => s.client === "claude-code");
    expect(claude?.snippet).toBe(
      "claude mcp add remstow -- npx -y @remstow/bridge@0.1.0 --server https://notes.example",
    );
    const cursor = setups.find((s) => s.client === "cursor");
    expect(JSON.parse(cursor?.snippet ?? "{}").mcpServers.remstow.args).toEqual([
      "-y",
      "@remstow/bridge@0.1.0",
      "--server",
      "https://notes.example",
    ]);
  });
});

describe("BRIDGE_VERSION", () => {
  it("is the bridge crate's version, so the app pins what the release built", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const { BRIDGE_VERSION } = await import("@/lib/bridges/setup");
    const cargo = readFileSync(
      resolve(process.cwd(), "../../crates/remstow-bridge/Cargo.toml"),
      "utf8",
    );
    expect(cargo).toMatch(new RegExp(`^version = "${BRIDGE_VERSION.replace(/\./g, "\\.")}"`, "m"));
  });
});
