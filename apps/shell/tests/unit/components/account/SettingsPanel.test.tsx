/**
 * Integration test: the Settings page's MCP section shows the paired clients
 * on the desktop, apart from the Agents section's folder cards.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "@/components/account/SettingsPanel";
import { sessionStore } from "@/lib/session";
import { install } from "../../../support/fake-engine";

vi.hoisted(() => {
  // The panel folds the MCP section out of the web build at module load. Stub
  // before imports so this suite renders the desktop surface.
  vi.stubEnv("VITE_DESKTOP", "true");
});

function renderRouted(component: () => JSX.Element) {
  return render(() => (
    <MemoryRouter>
      <Route path="*" component={component} />
    </MemoryRouter>
  ));
}

beforeEach(() => {
  sessionStore.signOut();
  install();
});

afterEach(() => {
  sessionStore.signOut();
  vi.unstubAllEnvs();
});

describe("SettingsPanel MCP section", () => {
  it("shows the paired clients under MCP, apart from the Agents section", async () => {
    renderRouted(() => <SettingsPanel />);
    await waitFor(() => expect(screen.getByText(/Add MCP client/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    const mcp = screen.getByText("MCP").closest("section");
    expect(mcp?.textContent).toContain("MCP clients");
    const agents = screen.getByText("Agents").closest("section");
    expect(agents?.textContent).not.toContain("MCP clients");
  });
});
