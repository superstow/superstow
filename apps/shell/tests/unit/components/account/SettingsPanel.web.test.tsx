/**
 * The Settings page in the web build: agents connect through a bridge (how to
 * connect one, instead of desktop pairings), and the idle lock is offered
 * because a web account always has a passphrase.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "@/components/account/SettingsPanel";
import { sessionStore } from "@/lib/session";
import { install } from "../../../support/fake-engine";

// The suite runs on the IPC fake engine, which has no server sessions; the
// account panel is covered by its own suite.
vi.mock("@/components/account/AccountPanel", () => ({ AccountPanel: () => null }));

beforeEach(() => {
  sessionStore.signOut();
  install();
});

afterEach(() => {
  sessionStore.signOut();
});

describe("SettingsPanel (web build)", () => {
  it("offers agent access and the bridge set-up, never desktop pairings", async () => {
    render(() => (
      <MemoryRouter>
        <Route path="*" component={() => <SettingsPanel />} />
      </MemoryRouter>
    ));
    await waitFor(() => expect(screen.getByTestId("connect-agent-guide")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getAllByText("Agent access").length).toBeGreaterThan(0);
    expect(screen.getByTestId("connect-agent-snippet").textContent).toContain("@remstow/bridge");
    expect(screen.queryByText(/Add MCP client/)).toBeNull();
  });

  it("offers the idle lock", async () => {
    render(() => (
      <MemoryRouter>
        <Route path="*" component={() => <SettingsPanel />} />
      </MemoryRouter>
    ));
    await waitFor(() => expect(screen.getByText("Locking")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText(/setting for this browser/)).toBeInTheDocument();
  });
});
