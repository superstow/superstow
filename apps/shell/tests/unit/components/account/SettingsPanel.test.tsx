/**
 * Integration test: the Settings page's MCP section composes the paired
 * clients list and the relay card under one heading.
 *
 * The relay is the always-on door and the pairings list is who holds keys;
 * they answer the same question and must read as one subject, not as a
 * product bolt-on. This test pins that grouping so a later edit cannot
 * quietly move the relay back to a section of its own.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "@/components/account/SettingsPanel";
import { sessionStore } from "@/lib/session";
import { install } from "../../../support/fake-engine";

vi.hoisted(() => {
  // The panel folds the relay card out of the web build at module load. Stub
  // before imports so this suite renders the desktop surface, the only one
  // where the relay exists.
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
  it("shows the paired clients and the relay card on one page", async () => {
    renderRouted(() => <SettingsPanel />);
    await waitFor(() => expect(screen.getByText("Always-on relay")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText(/Add MCP client/)).toBeInTheDocument();
  });

  it("keeps the relay out of the Agents section", async () => {
    renderRouted(() => <SettingsPanel />);
    await waitFor(() => expect(screen.getByText("MCP")).toBeInTheDocument(), {
      timeout: 3000,
    });
    const mcp = screen.getByText("MCP");
    const section = mcp.closest("section");
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain("Always-on relay");
    // And the Agents section carries only the folder cards.
    const agents = screen.getByText("Agents").closest("section");
    expect(agents?.textContent).not.toContain("Always-on relay");
  });
});
