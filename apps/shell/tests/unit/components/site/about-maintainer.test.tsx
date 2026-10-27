/**
 * The about page names the maintainer only when the build says who they are,
 * so no personal detail lives in the repository.
 */

import { render, screen } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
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
