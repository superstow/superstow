/**
 * Integration test for the MCP clients card: render against the seeded
 * mock, exercise revoke (arm/commit) and the Add MCP client modal entry.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpClientsList } from "@/components/account/McpClientsList";
import { install } from "@/lib/api/mock/install";
import { SEED_ACCOUNT_NUMBER } from "@/lib/api/mock/seed";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
});

describe("McpClientsList", () => {
  it("renders the seeded pairing row", async () => {
    render(() => <McpClientsList accountId={SEED_ACCOUNT_NUMBER} />);
    await waitFor(() => expect(screen.getByText("Claude Code (dev)")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByRole("button", { name: /Add MCP client/ })).toBeInTheDocument();
  });

  it("revoke is a two-click inline-confirm flow", async () => {
    render(() => <McpClientsList accountId={SEED_ACCOUNT_NUMBER} />);
    await waitFor(() => expect(screen.getByText("Claude Code (dev)")).toBeInTheDocument(), {
      timeout: 3000,
    });

    const revokeBtn = screen.getByRole("button", { name: /^Revoke$/ });
    fireEvent.click(revokeBtn);

    const armedBtn = await screen.findByRole("button", { name: /Click again to revoke/ });
    expect(armedBtn).toBeInTheDocument();
    expect(screen.getByText("Claude Code (dev)")).toBeInTheDocument();

    fireEvent.click(armedBtn);
    await waitFor(
      () => {
        expect(screen.queryByText("Claude Code (dev)")).not.toBeInTheDocument();
        expect(screen.getByText("No MCP clients paired yet.")).toBeInTheDocument();
      },
      { timeout: 3000 },
    );
  });

  it("opens the Add MCP client modal", async () => {
    render(() => <McpClientsList accountId={SEED_ACCOUNT_NUMBER} />);
    await waitFor(() => expect(screen.getByText("Claude Code (dev)")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Add MCP client/ }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByText("Name this client")).toBeInTheDocument();
  });
});
