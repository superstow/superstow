/**
 * Integration test: render the AccountPanel against the seeded mock and
 * exercise the panel's two interactive flows — session revoke (two-click
 * inline-confirm) and sign-out.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountPanel } from "@/components/account/AccountPanel";
import { AppShell } from "@/components/chrome/AppShell";
import { install } from "@/lib/api/mock/install";
import { SEED_ACCOUNT_NUMBER } from "@/lib/api/mock/seed";
import { clearBearer } from "@/lib/session";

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

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
});

describe("AccountPanel", () => {
  it("renders the seeded account information", async () => {
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText(SEED_ACCOUNT_NUMBER)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("Active")).toBeInTheDocument();
  });

  it("lists both seeded sessions and marks the current one", async () => {
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText("Mock dev session")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("Firefox on Linux")).toBeInTheDocument();
    expect(screen.getByText("This device")).toBeInTheDocument();
  });

  it("revoke is a two-click inline-confirm flow", async () => {
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText("Firefox on Linux")).toBeInTheDocument(), {
      timeout: 3000,
    });

    // Sessions card sits above the MCP-clients card; multiple Revoke
    // buttons now exist, so target the session row by its label and
    // walk to the nearest button.
    const sessionRow = screen.getByText("Firefox on Linux").closest("li") as HTMLElement;
    const revokeBtn = within(sessionRow).getByRole("button", { name: /^Revoke$/ });
    fireEvent.click(revokeBtn);

    const armedBtn = await within(sessionRow).findByRole("button", {
      name: /Click again to revoke/,
    });
    expect(armedBtn).toBeInTheDocument();
    expect(screen.getByText("Firefox on Linux")).toBeInTheDocument();

    // Second click commits.
    fireEvent.click(armedBtn);
    await waitFor(
      () => {
        expect(screen.queryByText("Firefox on Linux")).not.toBeInTheDocument();
        // Current session must still be present after the refetch lands.
        expect(screen.getByText("Mock dev session")).toBeInTheDocument();
      },
      { timeout: 3000 },
    );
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

describe("AppShell", () => {
  it("calls onSignOut when the Sign out button is clicked", () => {
    const onSignOut = vi.fn();
    renderRouted(() => (
      <AppShell onSignOut={onSignOut}>
        <div data-testid="content" />
      </AppShell>
    ));
    fireEvent.click(screen.getByRole("button", { name: /Sign out/ }));
    expect(onSignOut).toHaveBeenCalledOnce();
  });

  it("hides Sign out when onSignOut is not provided (anonymous shell)", () => {
    renderRouted(() => (
      <AppShell>
        <div />
      </AppShell>
    ));
    expect(screen.queryByRole("button", { name: /Sign out/ })).not.toBeInTheDocument();
  });

  it("renders children inside the main slot", () => {
    renderRouted(() => (
      <AppShell>
        <p>hello shell</p>
      </AppShell>
    ));
    const main = screen.getByRole("main");
    expect(within(main).getByText("hello shell")).toBeInTheDocument();
  });
});
