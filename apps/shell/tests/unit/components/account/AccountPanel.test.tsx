/**
 * Integration test: render the AccountPanel against the seeded fake transport
 * and exercise the identity card and the sessions card.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccountPanel } from "@/components/account/AccountPanel";
import { sessionStore } from "@/lib/session";
import { SEED_ACCOUNT_ID, seed } from "../../../support/fake-transport";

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
  seed();
});

afterEach(() => {
  sessionStore.signOut();
});

describe("AccountPanel", () => {
  it("renders the seeded account information", async () => {
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText(SEED_ACCOUNT_ID)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("Active")).toBeInTheDocument();
  });

  it("shows the account's sessions", async () => {
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText("Sessions")).toBeInTheDocument(), {
      timeout: 3000,
    });
  });
});
