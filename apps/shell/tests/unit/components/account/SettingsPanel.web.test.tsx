/**
 * The Settings page in the web build: no agent controls until the bridge
 * exists (an explanation instead), no MCP section, and the idle lock is
 * offered because a web account always has a passphrase.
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
  it("explains that agents cannot connect yet instead of offering folder cards", async () => {
    render(() => (
      <MemoryRouter>
        <Route path="*" component={() => <SettingsPanel />} />
      </MemoryRouter>
    ));
    await waitFor(() => expect(screen.getByTestId("agents-not-yet")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByText("MCP")).toBeNull();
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
