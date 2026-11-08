/**
 * The public pages: each renders, leads to sign-up, and quotes the plans from
 * the shared table rather than its own copy.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import type { Component } from "solid-js";
import { describe, expect, it } from "vitest";
import { About } from "@/components/site/About";
import { Landing } from "@/components/site/Landing";
import { Pricing } from "@/components/site/Pricing";
import { Privacy } from "@/components/site/Privacy";
import { Security } from "@/components/site/Security";
import { SiteLayout } from "@/components/site/SiteLayout";
import { Terms } from "@/components/site/Terms";
import { DURATIONS, SELF_HOSTED } from "@/lib/billing/plans";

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
    // In step two and in the setup guide further down.
    expect(screen.getAllByText(/claude mcp add superstow/).length).toBeGreaterThan(0);
    const h1 = screen.getByRole("heading", { level: 1 });
    // The rolling agent name is hidden from screen readers; they hear this.
    expect(h1).toHaveTextContent(/A vault for you\s*and your agents\./);
  });

  it("the landing walks through the four steps, each with a working demo", async () => {
    renderPage(Landing);
    for (const label of [
      "Private by default",
      "Shared on purpose",
      "Agents propose, you decide",
      "Trusted, where you say so",
    ]) {
      expect(screen.getByRole("region", { name: label })).toBeInTheDocument();
    }
    // The stage's demo, and one per phone screen; jsdom has no layout, so
    // every slot counts as near and mounts.
    expect((await screen.findAllByTestId("app-demo")).length).toBe(5);
    expect(screen.getByRole("group", { name: "Show a step in the demo" })).toBeInTheDocument();
  });

  it("the landing shows each agent's setup, with a way in for an unlisted one", () => {
    renderPage(Landing);
    fireEvent.click(screen.getByRole("radio", { name: "Codex" }));
    expect(screen.getByTestId("connect-agent-snippet")).toHaveTextContent(
      /^codex mcp add superstow/,
    );
    fireEvent.click(screen.getByRole("radio", { name: "Other" }));
    expect(screen.getByTestId("connect-agent-snippet")).toHaveTextContent(
      /^npx -y @superstow\/bridge/,
    );
  });

  it("the landing says plainly that we cannot read what notes say", () => {
    renderPage(Landing);
    expect(screen.getByText(/it cannot read what is in them/)).toBeInTheDocument();
  });

  it("pricing lists every duration from the shared table", () => {
    renderPage(Pricing);
    for (const d of DURATIONS) expect(screen.getByText(`$${d.dollars}`)).toBeInTheDocument();
    expect(screen.getByText("100 MB")).toBeInTheDocument();
    expect(screen.getByText(/no auto-renew/)).toBeInTheDocument();
  });

  it("pricing states the three access levels, and that trusted needs paid time", () => {
    renderPage(Pricing);
    for (const name of ["Private", "Shared", "Trusted"]) {
      expect(screen.getByRole("rowheader", { name })).toBeInTheDocument();
    }
    const trusted = screen.getByRole("rowheader", { name: "Trusted" }).closest("tr");
    expect(trusted).toHaveTextContent(/Needs paid time/);
    expect(trusted).toHaveTextContent(/write to it directly/);
  });

  it("pricing quotes self-hosting beside the plans, free and without limits", () => {
    renderPage(Pricing);
    expect(screen.getAllByRole("columnheader", { name: /Self-hosted/ })).toHaveLength(2);
    expect(screen.getByText("Your disk")).toBeInTheDocument();
    expect(screen.getByText(/Self-hosting is free and has every feature/)).toBeInTheDocument();
  });

  it("the landing says what works today, by kind of app, and what doesn't yet", () => {
    renderPage(Landing);
    const works = screen.getByTestId("works-with");
    expect(works).toHaveTextContent(/Chat apps\s*Claude Desktop\./);
    expect(works).toHaveTextContent(/Claude Code, Codex, OpenCode, and Cursor\./);
    expect(works).toHaveTextContent(/one-click Claude Desktop extension is in progress/);
    expect(within(works).getByRole("link", { name: "why not" })).toHaveAttribute(
      "href",
      "/security#web-browser",
    );
  });

  it("security explains why AI chat in a web browser can't connect", () => {
    renderPage(Security);
    const heading = screen.getByRole("heading", {
      name: "Why AI chat in a web browser can't connect",
    });
    expect(heading).toHaveAttribute("id", "web-browser");
    expect(screen.getByText(/keeps the server unable to read your notes/)).toBeInTheDocument();
  });

  it("the landing's plans include self-hosting", () => {
    renderPage(Landing);
    expect(screen.getByText(SELF_HOSTED.blurb)).toBeInTheDocument();
  });

  it("security, privacy and terms render their headings", () => {
    renderPage(Security);
    expect(screen.getByRole("heading", { name: /What Superstow protects/ })).toBeInTheDocument();
    expect(screen.getByText(/There is no passphrase reset/)).toBeInTheDocument();
    renderPage(Privacy);
    expect(screen.getByRole("heading", { name: "Privacy policy" })).toBeInTheDocument();
    renderPage(Terms);
    expect(screen.getByRole("heading", { name: "Terms of service" })).toBeInTheDocument();
  });

  it("about says it is one person and their agents, and what that means", () => {
    renderPage(About);
    expect(
      screen.getByRole("heading", { name: "One person, and a few agents." }),
    ).toBeInTheDocument();
    // No name is set in the test build, so none is invented.
    expect(screen.getByText(/built and run by one person\./)).toBeInTheDocument();
    expect(screen.getByText(/one person's pace/)).toBeInTheDocument();
    expect(screen.getByText(/export every\s+note as markdown/)).toBeInTheDocument();
  });

  it("the layout carries the navigation and the footer links a careful reader looks for", () => {
    renderPage(() => null);
    // "Source" appears only when the operator sets the repository address.
    for (const name of ["Pricing", "Security", "About", "Privacy", "Terms"]) {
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
