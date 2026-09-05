/**
 * Integration test: render the AccountPanel against the seeded fake engine and
 * exercise the identity card and the MCP-clients list.
 *
 * The sessions flows from the hosted mock are gone: a local vault is one
 * process holding one key, so the desktop build folds the sessions card away
 * (the transport refuses the domain outright). Sessions are a retired subject
 * here, not a hidden empty state.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountPanel } from "@/components/account/AccountPanel";
import { sessionStore } from "@/lib/session";
import { install, SEED_ACCOUNT_ID } from "../../../support/fake-engine";

vi.hoisted(() => {
  // The panel reads import.meta.env.VITE_DESKTOP at module-load to fold the
  // server-sessions card out of the desktop build. Stub it before imports so
  // this suite renders the desktop surface — the only surface the IPC
  // transport can serve.
  vi.stubEnv("VITE_DESKTOP", "true");
});

/**
 * Render a component inside a router context. AppShell uses <A>, which
 * requires it.
 */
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

describe("AccountPanel", () => {
  it("renders the seeded account information", async () => {
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText(SEED_ACCOUNT_ID)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("Active")).toBeInTheDocument();
  });

  it("folds the server-sessions card out of the desktop build", async () => {
    // desktop wire: there are no server sessions on a local vault, so the
    // card is folded away rather than rendered empty.
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText(SEED_ACCOUNT_ID)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByText("Sessions")).not.toBeInTheDocument();
  });

  it("renders the MCP-clients list with the seeded pairing and an Add button", async () => {
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText("Claude Code (dev)")).toBeInTheDocument(), {
      timeout: 3000,
    });
    const addBtn = screen.getByRole("button", { name: /Add MCP client/ });
    expect(addBtn).toBeEnabled();
  });
});
