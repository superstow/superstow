/**
 * Integration test: render the AccountPanel against the seeded fake transport
 * and exercise the identity card and the sessions card.
 */

import { screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountPanel } from "@/components/account/AccountPanel";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { SEED_ACCOUNT_ID, seed } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";

beforeEach(() => {
  sessionStore.signOut();
  seed();
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStore.signOut();
});

/** Under the boundary the layout puts round it, which one card's failure must not reach. */
const renderInLayout = () =>
  renderRouted(() => (
    <RouteErrorBoundary>
      <AccountPanel />
    </RouteErrorBoundary>
  ));

describe("AccountPanel", () => {
  it("renders the seeded account information", async () => {
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText(SEED_ACCOUNT_ID)).toBeInTheDocument());
    expect(screen.getByText("Active")).toBeInTheDocument();
  });

  it("says so in the card when sessions fail to load, and keeps the rest of the page", async () => {
    vi.spyOn(transport.sessions, "list").mockRejectedValue(new Error("502"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderInLayout();
    await screen.findByText("Couldn't load sessions.");
    expect(screen.queryByText("This page stopped working.")).toBeNull();
    expect(screen.getByText(SEED_ACCOUNT_ID)).toBeInTheDocument();
  });

  it("says so when the account fails to load, rather than losing the page", async () => {
    vi.spyOn(transport.account, "get").mockRejectedValue(new Error("502"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    renderInLayout();
    await screen.findByText("Couldn't load your account.");
    expect(screen.queryByText("This page stopped working.")).toBeNull();
  });

  it("shows the account's sessions", async () => {
    renderRouted(() => <AccountPanel />);
    await waitFor(() => expect(screen.getByText("Sessions")).toBeInTheDocument());
  });
});
