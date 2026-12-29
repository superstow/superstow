/**
 * The public site: anyone can sign up for the free plan, paid plans open
 * later, and the source and the bridge are public.
 * Nothing on the site may offer what a visitor cannot have today, and every
 * page a payment reviewer looks for is one click from the footer.
 *
 * The flags are constants, so a test that needs the other value mocks the
 * module before loading the pages fresh.
 */

import { render, screen, within } from "@solidjs/testing-library";
import type { Component } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SOURCE = "https://example.com/superstow";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("@/lib/site/source");
  vi.resetModules();
});

type PageName = "Landing" | "Pricing" | "About" | "Security" | "Terms" | "Privacy" | "Refunds";

/** The site as it is while the source is private. */
async function sourcePrivate() {
  const real = await vi.importActual<typeof import("@/lib/site/source")>("@/lib/site/source");
  vi.doMock("@/lib/site/source", () => ({ ...real, SOURCE_PUBLIC: false }));
}

/** Loads the router and the site fresh (after any env stub or mock), then
 *  renders `page` inside the site's frame. */
async function renderSite(page: PageName | null) {
  const { createMemoryHistory, MemoryRouter, Route } = await import("@solidjs/router");
  const { SiteLayout } = await import("@/components/site/SiteLayout");
  const pages: Record<PageName, () => Promise<Component>> = {
    Landing: async () => (await import("@/components/site/Landing")).Landing,
    Pricing: async () => (await import("@/components/site/Pricing")).Pricing,
    About: async () => (await import("@/components/site/About")).About,
    Security: async () => (await import("@/components/site/Security")).Security,
    Terms: async () => (await import("@/components/site/Terms")).Terms,
    Privacy: async () => (await import("@/components/site/Privacy")).Privacy,
    Refunds: async () => (await import("@/routes/(site)/refunds")).default,
  };
  const Page: Component = page ? await pages[page]() : () => null;
  const history = createMemoryHistory();
  history.set({ value: "/" });
  render(() => (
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

const main = () => screen.getByRole("main");
const footer = () => screen.getByRole("navigation", { name: "Footer" });

describe("signing up", () => {
  it("the header offers Sign in and Sign up, and no beta mark", async () => {
    await renderSite(null);
    expect(screen.getAllByRole("link", { name: "Sign in" })[0]).toHaveAttribute("href", "/signin");
    expect(screen.getAllByRole("link", { name: "Sign up" })[0]).toHaveAttribute("href", "/signup");
    expect(screen.getByRole("banner")).not.toHaveTextContent(/beta/i);
  });

  it.each(["Landing", "Pricing"] as const)("%s offers a free sign-up", async (page) => {
    await renderSite(page);
    expect(within(main()).getAllByRole("link", { name: "Sign up free" })[0]).toHaveAttribute(
      "href",
      "/signup",
    );
    expect(document.body).not.toHaveTextContent(/private beta|by invite/i);
  });

  it("pricing shows the prices, says paid plans open soon and offers no way to pay", async () => {
    await renderSite("Pricing");
    expect(main()).toHaveTextContent(/Paid plans open soon/);
    expect(main()).toHaveTextContent(/\$\d+/);
    expect(screen.queryByRole("link", { name: /Add time/ })).toBeNull();
    // What the free plan leaves out: trusted writes always wait for review.
    const trusted = screen.getByRole("rowheader", { name: /without review/ }).closest("tr");
    expect(trusted).toHaveTextContent(/waits for your review/);
  });
});

describe("the footer", () => {
  it("links every page a careful reader or a payment reviewer looks for", async () => {
    vi.stubEnv("VITE_SUPPORT_EMAIL", "help@example.com");
    await renderSite(null);
    for (const [name, href] of [
      ["Pricing", "/pricing"],
      ["Terms", "/terms"],
      ["Privacy", "/privacy"],
      ["Refunds", "/refunds"],
      ["Contact", "mailto:help@example.com"],
      ["Licences", "/licenses.txt"],
    ]) {
      expect(within(footer()).getByRole("link", { name })).toHaveAttribute("href", href);
    }
    // A file, not a page: without this the router would open its not-found page.
    expect(within(footer()).getByRole("link", { name: "Licences" })).toHaveAttribute(
      "rel",
      expect.stringContaining("external"),
    );
  });
});

describe("an offline backup", () => {
  it.each([
    [
      "Privacy",
      "Exampleland",
      /encrypted copy of the backups on an offline drive in Exampleland\. Each copy is deleted within 30 days\./,
    ],
    ["Security", "Exampleland", /encrypted copy of the backups on an offline drive in Exampleland/],
    ["Privacy", "", null],
    ["Security", "", null],
  ] as const)("%s says where it is kept only when there is one (%o)", async (page, country, said) => {
    vi.stubEnv("VITE_OFFLINE_BACKUP_COUNTRY", country);
    await renderSite(page);
    if (said) expect(main()).toHaveTextContent(said);
    else expect(main()).not.toHaveTextContent(/offline drive/);
  });
});

describe("emails to the operator", () => {
  it.each([
    [
      "mailto:help@example.com",
      "Example Mail (Exampleland)",
      /hosted by Example Mail \(Exampleland\)\./,
    ],
    ["mailto:help@example.com", "", /your address, to answer you\./],
    ["", "Example Mail (Exampleland)", null],
  ])("contact %o, mailbox %o: says only what is so", async (contact, host, said) => {
    vi.stubEnv("VITE_CONTACT", contact);
    vi.stubEnv("VITE_SUPPORT_EMAIL", "");
    vi.stubEnv("VITE_EMAIL_HOSTING", host);
    await renderSite("Privacy");
    if (said) expect(main()).toHaveTextContent(said);
    else expect(main()).not.toHaveTextContent(/Emails you send us|Example Mail/);
  });
});

describe("refunds", () => {
  it("the route states the policy", async () => {
    vi.stubEnv("VITE_SUPPORT_EMAIL", "help@example.com");
    await renderSite("Refunds");
    const page = main();
    expect(
      within(page).getByRole("heading", { name: "Refund and cancellation policy" }),
    ).toBeInTheDocument();
    expect(page).toHaveTextContent(/within 14 days of buying it/);
    expect(within(page).getAllByRole("link", { name: "help@example.com" })[0]).toHaveAttribute(
      "href",
      "mailto:help@example.com",
    );
    expect(page).toHaveTextContent(/Dodo Payments, the merchant of record/);
    expect(page).toHaveTextContent(/3 to 15 business days/);
    expect(page).toHaveTextContent(/where the law gives you a right to one/);
    expect(page).toHaveTextContent(/nothing to cancel/);
    expect(page).toHaveTextContent(/Partial refunds are not offered/);
    expect(document.title).toBe("Refunds and cancellation");
  });

  it.each(["Terms", "Pricing"] as const)("%s links to the refund policy", async (page) => {
    await renderSite(page);
    const links = within(main())
      .getAllByRole("link")
      .filter((a) => a.getAttribute("href") === "/refunds");
    expect(links.length).toBeGreaterThan(0);
  });
});

describe("while the source is private", () => {
  beforeEach(sourcePrivate);

  it("never links to it, even when the build names it", async () => {
    vi.stubEnv("VITE_SOURCE_URL", SOURCE);
    await renderSite("Landing");
    expect(within(footer()).queryByRole("link", { name: "Source" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Read the source" })).toBeNull();
    expect(screen.queryAllByRole("link").some((a) => a.getAttribute("href") === SOURCE)).toBe(
      false,
    );
  });

  it("says the source will be published, not that it is open source", async () => {
    await renderSite("Landing");
    expect(document.body).not.toHaveTextContent(/Open source/i);
    expect(screen.getByRole("contentinfo")).toHaveTextContent(
      /source will be published under the AGPL/i,
    );
  });

  it.each([
    "About",
    "Security",
    "Terms",
    "Pricing",
  ] as const)("%s makes no open-source or self-hosting claim", async (page) => {
    vi.stubEnv("VITE_SOURCE_URL", SOURCE);
    await renderSite(page);
    expect(main()).not.toHaveTextContent(/open source|self-host|own server/i);
    expect(main()).not.toHaveTextContent(/source repository/i);
  });

  it.each(["Landing", "Pricing"] as const)("%s leaves out the self-hosted plan", async (page) => {
    await renderSite(page);
    expect(screen.queryByText(/Self-hosted/)).toBeNull();
  });

  it("security reports go to the security address", async () => {
    vi.stubEnv("VITE_SOURCE_URL", SOURCE);
    await renderSite("Security");
    expect(screen.getByRole("link", { name: "security@superstow.com" })).toHaveAttribute(
      "href",
      "mailto:security@superstow.com",
    );
  });
});

describe("a self-hosted copy", () => {
  it.each([
    "Landing",
    "About",
    "Security",
    "Terms",
    "Privacy",
    "Refunds",
  ] as const)("%s never gives the hosted service's addresses as its own", async (page) => {
    await renderSite(page);
    expect(document.body.innerHTML).not.toMatch(/@superstow\.com/);
    expect(within(footer()).queryByRole("link", { name: "Contact" })).toBeNull();
  });
});

describe("once the source is public", () => {
  it.each([
    ["ours by default", "", "https://github.com/superstow/superstow"],
    ["the copy's own when set", `${SOURCE}/`, SOURCE],
    ["the copy's own, as a clone address", `${SOURCE}.git/`, SOURCE],
  ])("links it and offers self-hosting: %s", async (_name, setting, url) => {
    vi.stubEnv("VITE_SOURCE_URL", setting);
    await renderSite("Landing");
    expect(within(footer()).getByRole("link", { name: "Source" })).toHaveAttribute("href", url);
    expect(screen.getByRole("link", { name: "Read the source" })).toHaveAttribute("href", url);
    expect(screen.getAllByText(/Self-hosted/).length).toBeGreaterThan(0);
    expect(screen.getByText(/Open source, AGPL/)).toBeInTheDocument();
  });

  const ADVISORY = "https://github.com/superstow/superstow/security/advisories/new";
  it.each([
    ["the advisory form when no address is set", "", [ADVISORY]],
    ["both, given an email", "mailto:s@example.com", ["mailto:s@example.com", ADVISORY]],
    [
      "both, given a web address",
      "https://example.com/report",
      ["https://example.com/report", ADVISORY],
    ],
  ])("security reports go to %s", async (_name, setting, hrefs) => {
    vi.stubEnv("VITE_SECURITY_URL", setting);
    await renderSite("Security");
    const said = screen.getByText(/Report security issues privately/);
    const links = within(said)
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(links).toEqual([...hrefs, "/privacy"]);
  });
});

describe("connecting an agent", () => {
  it("the landing says to sign up, and gives the prompt and the setup", async () => {
    await renderSite("Landing");
    const agents = screen.getByRole("region", { name: "Connect the agent you already use." });
    expect(agents).toHaveTextContent(/Sign up/);
    expect(agents).not.toHaveTextContent(/invite/i);
    expect(within(agents).getByTestId("connect-agent-prompt")).toBeInTheDocument();
    expect(within(agents).getByTestId("connect-agent-snippet")).toBeInTheDocument();
  });
});
