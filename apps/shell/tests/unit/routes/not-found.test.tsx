/**
 * An address the app has no page for shows a plain not-found page in the
 * public site's frame, with a way home, instead of an empty screen. It reads
 * the same for every unknown address, so it says nothing about whether a note,
 * folder or account exists. The routes below mirror the file routes: the
 * catch-all sits in the public site's group, beside its real pages, and the
 * workspace's deep links and the top-level pages sit beside that group, as
 * they do in the app.
 */

import { Route } from "@solidjs/router";
import { screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { SITE_HOME } from "@/lib/routes";
import SiteRoutes from "@/routes/(site)";
import NotFoundRoute from "@/routes/(site)/[...404]";
import PricingRoute from "@/routes/(site)/pricing";
import { renderRoutes } from "../../support/router";

const HEADING = "Page not found";

function renderAt(path: string) {
  return renderRoutes(path, () => (
    <>
      <Route path="/" component={SiteRoutes}>
        <Route path="/" component={() => <p>landing</p>} />
        <Route path="/pricing" component={PricingRoute} />
        <Route path="*404" component={NotFoundRoute} />
      </Route>
      <Route path="/" component={(props) => <div>{props.children}</div>}>
        <Route path="/notes/:id" component={() => <p>note page</p>} />
        <Route path="/reviewing/edit/:id" component={() => <p>edit page</p>} />
        <Route path="/settings" component={() => <p>settings page</p>} />
      </Route>
      <Route path="/unlock" component={() => <p>unlock page</p>} />
    </>
  ));
}

describe("unknown addresses", () => {
  it.each([
    "/_design",
    "/no-such-page",
    "/notes",
    "/notes/some-id/extra",
    "/settings/x",
  ])("%s shows the not-found page with a link home", async (path) => {
    renderAt(path);
    expect(await screen.findByRole("heading", { name: HEADING })).toBeInTheDocument();
    const main = screen.getByRole("main");
    const home = Array.from(main.querySelectorAll("a")).find(
      (a) => a.getAttribute("href") === SITE_HOME,
    );
    expect(home).toBeDefined();
  });

  it("reads the same whatever the address", async () => {
    const texts: string[] = [];
    for (const path of ["/a", "/drafts/abc", "/folders/work/plans", "/accounts/someone"]) {
      const { unmount } = renderAt(path);
      await screen.findByRole("heading", { name: HEADING });
      texts.push(screen.getByRole("main").textContent ?? "");
      unmount();
    }
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).not.toMatch(/\b(abc|plans|someone)\b/);
  });

  it("a real page does not show it", async () => {
    renderAt("/pricing");
    expect(await screen.findByText(/no auto-renew/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: HEADING })).toBeNull();
  });

  it.each([
    ["/notes/abc", "note page"],
    ["/reviewing/edit/x", "edit page"],
    ["/settings", "settings page"],
    ["/unlock", "unlock page"],
  ])("the deep link %s still reaches its own page", async (path, text) => {
    renderAt(path);
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: HEADING })).toBeNull();
  });

  it("asks search engines not to index it, and takes the request away on leaving", async () => {
    const { unmount } = renderAt("/no-such-page");
    await screen.findByRole("heading", { name: HEADING });
    const robots = () => document.head.querySelector<HTMLMetaElement>('meta[name="robots"]');
    expect(robots()?.content).toBe("noindex");
    unmount();
    expect(robots()).toBeNull();
  });

  it("a real page carries no robots tag", async () => {
    renderAt("/pricing");
    await screen.findByText(/no auto-renew/);
    expect(document.head.querySelector('meta[name="robots"]')).toBeNull();
  });

  it("the home page does not show it", async () => {
    renderAt("/");
    expect(await screen.findByText("landing")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: HEADING })).toBeNull();
  });
});
