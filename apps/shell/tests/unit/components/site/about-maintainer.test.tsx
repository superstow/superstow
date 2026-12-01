/**
 * The about page names the maintainer only when the build says who they are,
 * so no personal detail lives in the repository; and its write-in line points
 * at our address only on our own build.
 */

import { render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("@/lib/site/source");
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** Loads the page after the env is stubbed. The router is loaded alongside
 *  it, since resetting modules gives the page a fresh router of its own. */
async function renderAbout() {
  const { createMemoryHistory, MemoryRouter, Route } = await import("@solidjs/router");
  const { About } = await import("@/components/site/About");
  const history = createMemoryHistory();
  history.set({ value: "/about" });
  render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={About} />
    </MemoryRouter>
  ));
}

describe("About, with the maintainer set at build time", () => {
  it("names them, linked when a link is given", async () => {
    vi.stubEnv("VITE_MAINTAINER_NAME", "Sam Example");
    vi.stubEnv("VITE_MAINTAINER_URL", "https://example.com");
    await renderAbout();
    expect(screen.getByRole("link", { name: "Sam Example" })).toHaveAttribute(
      "href",
      "https://example.com",
    );
  });

  it("names them as plain text without a link", async () => {
    vi.stubEnv("VITE_MAINTAINER_NAME", "Sam Example");
    await renderAbout();
    expect(screen.getByText(/one person:\s*Sam Example\./)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Sam Example" })).toBeNull();
  });
});

describe("About, why and what's next", () => {
  it("says why Superstow exists, before what that means for you", async () => {
    await renderAbout();
    const why = screen.getByRole("heading", { name: "Why I built Superstow" });
    const means = screen.getByRole("heading", { name: "What that means for you" });
    expect(why.compareDocumentPosition(means) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(/more than 2,000 notes/)).toBeInTheDocument();
    expect(screen.getByText(/Quality over quantity\./)).toBeInTheDocument();
    expect(
      screen.getByText(/lands until I've read it, unless I've chosen to trust it\./),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/It's yours to leave\. Export every note whenever you like\./),
    ).toBeInTheDocument();
  });

  it("lists what's next, with the labels in bold", async () => {
    await renderAbout();
    expect(screen.getByRole("heading", { name: "What's next" })).toBeInTheDocument();
    expect(screen.getByText("Always-on access.").tagName).toBe("STRONG");
    expect(screen.getByText("serve").tagName).toBe("CODE");
    expect(screen.getByText(/Linux as a first-class target/)).toBeInTheDocument();
    expect(screen.getByText("More file types,").tagName).toBe("STRONG");
    expect(
      screen.getByText(/never locked in: you can export every note as markdown at any time/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/whole vault|Markdown/)).toBeNull();
    expect(screen.queryByText(/Next up is a one-click/)).toBeNull();
  });
});

describe("About, the write-in line", () => {
  it("goes to the hello address on the hosted build, not the privacy contact", async () => {
    vi.stubEnv("VITE_CONTACT", "mailto:privacy@example.com");
    await renderAbout();
    expect(screen.getByRole("link", { name: "write in" })).toHaveAttribute(
      "href",
      "mailto:hello@superstow.com",
    );
  });

  it("follows the build setting when one is given", async () => {
    vi.stubEnv("VITE_HELLO_URL", "mailto:hi@example.com");
    await renderAbout();
    expect(screen.getByRole("link", { name: "write in" })).toHaveAttribute(
      "href",
      "mailto:hi@example.com",
    );
  });

  it("is left out of a self-hosted copy that sets no address", async () => {
    vi.doMock("@/lib/site/source", () => ({ SOURCE_PUBLIC: true }));
    vi.stubEnv("VITE_CONTACT", "mailto:privacy@example.com");
    await renderAbout();
    expect(screen.queryByRole("link", { name: "write in" })).toBeNull();
    expect(screen.queryByText(/hello@superstow\.com/)).toBeNull();
  });
});
