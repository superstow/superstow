/**
 * The public pages: each renders and quotes the plans from the shared table
 * rather than its own copy. What the public site offers and hides (sign-up,
 * the source, self-hosting, the bridge's setup) is covered in `public-site.test.tsx`.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { screen, within } from "@solidjs/testing-library";
import type { Component } from "solid-js";
import { describe, expect, it } from "vitest";
import { About } from "@/components/site/About";
import { Landing } from "@/components/site/Landing";
import { computersCell, Pricing } from "@/components/site/Pricing";
import { Privacy } from "@/components/site/Privacy";
import { Security } from "@/components/site/Security";
import { SiteLayout } from "@/components/site/SiteLayout";
import { Terms } from "@/components/site/Terms";
import { DURATIONS } from "@/lib/billing/plans";
import Home from "@/routes/(site)/index";
import { renderRouted } from "../../../support/router";

/** `text` as a pattern, matching however the page wraps its lines. */
function words(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+"));
}

const HERE = dirname(fileURLToPath(import.meta.url));
const MANIFEST = resolve(HERE, "..", "..", "..", "..", "public", "manifest.webmanifest");

function renderPage(Page: Component) {
  return renderRouted(
    () => (
      <SiteLayout>
        <Page />
      </SiteLayout>
    ),
    "/",
  );
}

describe("public pages", () => {
  it("the landing's headline", () => {
    renderPage(Landing);
    const h1 = screen.getByRole("heading", { level: 1 });
    // The rolling agent name is hidden from screen readers; they hear this.
    expect(h1).toHaveTextContent(/A vault for you\s*and your agents\./);
  });

  it("the home page's description and the app manifest keep the hero's promise", () => {
    const promise = /ask before they write, unless you trust them to\.$/;
    renderRouted(Home, "/");
    const description = document.head.querySelector('meta[name="description"]');
    expect(description?.getAttribute("content")).toMatch(promise);
    const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as { description: string };
    expect(manifest.description).toMatch(promise);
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

  it("the landing's review step says what reviewing buys you", () => {
    renderPage(Landing);
    expect(screen.getByRole("region", { name: "Agents propose, you decide" })).toHaveTextContent(
      /Accept it, edit it, or throw it away\. So your memory stays small enough to read and trust\.$/,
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

  it("pricing says the free plan's one bridge serves every app on one computer", () => {
    renderPage(Pricing);
    const bridges = screen
      .getByRole("rowheader", { name: "Connected agents (bridges)" })
      .closest("tr");
    const [free, paid] = within(bridges as HTMLElement).getAllByRole("cell");
    expect(free).toHaveTextContent(/^1 computer, all its apps$/);
    expect(computersCell(2)).toBe("2 computers, all their apps");
    expect(computersCell(null)).toBe("No limit");
    expect(paid).toHaveTextContent(/^No limit$/);
    expect(
      screen.getByText(/through one connected bridge, which every app on one computer can use\./),
    ).toBeInTheDocument();
    expect(screen.getByText(/connects agents on every computer you use/)).toBeInTheDocument();
    renderPage(Terms);
    expect(screen.getByText(/adds more room and agents on more\s+computers/)).toBeInTheDocument();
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

  it("the landing says what works today, by kind of app, and what doesn't yet", () => {
    renderPage(Landing);
    const works = screen.getByTestId("works-with");
    expect(works).toHaveTextContent(/Chat apps\s*Claude Desktop\./);
    expect(works).toHaveTextContent(/Claude Code, Codex, Grok Build, OpenCode, and Cursor\./);
    expect(works).toHaveTextContent(/one-click Claude Desktop extension is planned\./);
    expect(works).not.toHaveTextContent(/in progress/);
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

  it("privacy lists everything the browser keeps, and the name on the card", () => {
    renderPage(Privacy);
    // What lib/bridge-approval.ts keeps while a bridge waits for approval.
    expect(
      screen.getByText(/bridge's code and its approval secret, in local storage/),
    ).toBeInTheDocument();
    // What lib/notices/store.ts keeps for the bell across a reload.
    expect(
      screen.getByText(/bell's count is kept in this browser \(local storage\)/),
    ).toBeInTheDocument();
    expect(screen.getByText(/the name on the card/)).toBeInTheDocument();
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

  it("privacy gives the log and backup retention the server is set to", () => {
    renderPage(Privacy);
    expect(screen.getByText(/kept for at most 30 days/)).toBeInTheDocument();
    expect(
      screen.getByText(/backups holding it expire on their own schedule, within 30 days/),
    ).toBeInTheDocument();
  });

  it("pricing, terms and privacy give the history rule the server keeps", () => {
    renderPage(Pricing);
    const history = screen
      .getByRole("rowheader", { name: "Earlier versions of a note" })
      .closest("tr");
    const [free, paid] = within(history as HTMLElement).getAllByRole("cell");
    expect(free).toHaveTextContent(/^7 days$/);
    expect(paid).toHaveTextContent(/^90 days$/);
    expect(
      screen.getByText(
        words(
          "For 30 days after your time runs out, the paid plan's rule for earlier versions still applies (up to 90 days back). After that the free plan's applies: earlier versions of a note older than 7 days are removed, and each note's latest version is always kept. Every version from the last 24 hours is kept; older ones are kept one per editing session",
        ),
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        words(
          "For 30 days after your time runs out, the paid plan's rule for earlier versions still applies (up to 90 days back); then the free plan's 7 days apply.",
        ),
      ),
    ).toBeInTheDocument();
    renderPage(Terms);
    expect(
      screen.getByText(
        words(
          "For 30 days the paid plan's rule for earlier versions still applies (up to 90 days back); after that, as on the free plan, earlier versions of a note older than 7 days are removed.",
        ),
      ),
    ).toBeInTheDocument();
    renderPage(Privacy);
    expect(
      screen.getByText(
        words(
          "earlier versions of a note are kept for 7 days; paid time keeps them for 90 days, and that rule lasts 30 days after paid time ends. Every version from the last 24 hours is kept; older ones are kept one per editing session, and with paid time, after 30 days, one per day. A version that a proposal waiting for your review, or an undo, still needs is kept until that is settled. A removed version can stay in backups, which expire on their own schedule, within 30 days.",
        ),
      ),
    ).toBeInTheDocument();
  });

  it("privacy says the device cookie lasts 400 days from the browser's last sign-in", () => {
    renderPage(Privacy);
    expect(
      screen.getByText(/kept for up to 400 days after that browser last\s+signed in/),
    ).toBeInTheDocument();
  });

  it("about says it is one person and their agents, and what that means", () => {
    renderPage(About);
    expect(
      screen.getByRole("heading", { name: "One person, and a few agents." }),
    ).toBeInTheDocument();
    // No name is set in the test build, so none is invented.
    expect(screen.getByText(/built and run by one person\./)).toBeInTheDocument();
    expect(screen.getByText(/one person's pace/)).toBeInTheDocument();
    expect(
      screen.getByText(/you can export every\s+note as markdown at any time, and anyone/),
    ).toBeInTheDocument();
  });

  it("the layout carries the navigation and the footer links a careful reader looks for", () => {
    renderPage(() => null);
    // "Contact" appears only when the build sets an address.
    for (const name of ["Pricing", "Security", "About", "Privacy", "Terms", "Refunds", "Source"]) {
      expect(screen.getAllByRole("link", { name }).length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("link", { name: "Skip to content" })).toBeInTheDocument();
    expect(screen.getByRole("navigation", { name: "Footer" })).toBeInTheDocument();
    // The header leads with the pages and the way in, not an in-page anchor.
    expect(screen.queryByRole("link", { name: "How it works" })).toBeNull();
  });
});
