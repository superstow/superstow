/**
 * The public pages: each renders, leads to sign-up, and quotes the plans from
 * the shared table rather than its own copy.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen } from "@solidjs/testing-library";
import type { Component } from "solid-js";
import { describe, expect, it } from "vitest";
import { Landing } from "@/components/site/Landing";
import { Pricing } from "@/components/site/Pricing";
import { Privacy } from "@/components/site/Privacy";
import { Security } from "@/components/site/Security";
import { SiteLayout } from "@/components/site/SiteLayout";
import { Terms } from "@/components/site/Terms";
import { DURATIONS } from "@/lib/billing/plans";

function renderPage(Page: Component) {
  const history = createMemoryHistory();
  history.set({ value: "/" });
  return render(() => (
    <MemoryRouter history={history}>
      <Route
        path="*"
        component={() => (
          <SiteLayout>
            <Page />
          </SiteLayout>
        )}
      />
    </MemoryRouter>
  ));
}

describe("public pages", () => {
  it("the landing leads to sign-up and shows the one connect line", () => {
    renderPage(Landing);
    const starts = screen.getAllByRole("link", { name: /Start free/ });
    expect(starts.every((a) => a.getAttribute("href") === "/signup")).toBe(true);
    expect(screen.getByText(/claude mcp add remstow/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(/ask before they write/);
  });

  it("the landing shows each agent's setup, with a way in for an unlisted one", () => {
    renderPage(Landing);
    fireEvent.click(screen.getByRole("radio", { name: "Codex" }));
    expect(screen.getByTestId("connect-agent-snippet")).toHaveTextContent(/^codex mcp add remstow/);
    fireEvent.click(screen.getByRole("radio", { name: "Other" }));
    expect(screen.getByTestId("connect-agent-snippet")).toHaveTextContent(
      /^npx -y @remstow\/bridge/,
    );
  });

  it("the landing says plainly that we cannot read what notes say", () => {
    renderPage(Landing);
    expect(screen.getByText(/we cannot read what is in them/)).toBeInTheDocument();
  });

  it("pricing lists every duration from the shared table", () => {
    renderPage(Pricing);
    for (const d of DURATIONS) expect(screen.getByText(`€${d.euros}`)).toBeInTheDocument();
    expect(screen.getByText("100 MB")).toBeInTheDocument();
    expect(screen.getByText(/no auto-renew/)).toBeInTheDocument();
  });

  it("security, privacy and terms render their headings", () => {
    renderPage(Security);
    expect(screen.getByRole("heading", { name: /What we protect/ })).toBeInTheDocument();
    expect(screen.getByText(/There is no passphrase reset/)).toBeInTheDocument();
    renderPage(Privacy);
    expect(screen.getByRole("heading", { name: "Privacy policy" })).toBeInTheDocument();
    renderPage(Terms);
    expect(screen.getByRole("heading", { name: "Terms of service" })).toBeInTheDocument();
  });

  it("the layout carries the navigation and the footer links a careful reader looks for", () => {
    renderPage(() => null);
    // "Source" appears only when the operator sets the repository address.
    for (const name of ["Pricing", "Security", "Privacy", "Terms"]) {
      expect(screen.getAllByRole("link", { name }).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("link", { name: "Skip to content" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Footer" })).toBeInTheDocument();
    expect(screen.getByText("Open source, AGPL")).toBeInTheDocument();
    // The header leads with the pages and the way in, not an in-page anchor.
    expect(screen.queryByRole("link", { name: "How it works" })).toBeNull();
    expect(screen.getAllByRole("link", { name: "Start free" }).length).toBeGreaterThan(0);
  });
});
