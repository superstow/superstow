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
