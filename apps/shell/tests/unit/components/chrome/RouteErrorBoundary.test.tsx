/**
 * A page that throws, usually a resource read in its render, must leave the app
 * recoverable: a message, a retry that really runs the page again, and a way out.
 */

import { Route, useNavigate } from "@solidjs/router";
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { createResource, type JSX, Suspense } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { WORKSPACE_HOME } from "@/lib/routes";
import { renderRoutes } from "../../../support/router";

const load = vi.fn<() => Promise<string>>();

function Page(): JSX.Element {
  const [data] = createResource(() => load());
  const navigate = useNavigate();
  return (
    <div>
      <p data-testid="page">{data()}</p>
      <button type="button" onClick={() => navigate("/other")}>
        leave
      </button>
    </div>
  );
}

function renderAt(path: string, home?: string) {
  return renderRoutes(
    path,
    () => (
      <>
        <Route path="/page" component={Page} />
        <Route path="/other" component={() => <p data-testid="other">other</p>} />
        <Route path={WORKSPACE_HOME} component={() => <p data-testid="home">home</p>} />
        <Route path="/" component={() => <p data-testid="landing">landing</p>} />
      </>
    ),
    (props) => (
      <RouteErrorBoundary home={home}>
        <Suspense>{props.children}</Suspense>
      </RouteErrorBoundary>
    ),
  ).history;
}

const failed = () => screen.findByText("This page stopped working.");

beforeEach(() => {
  load.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RouteErrorBoundary", () => {
  it("shows a recoverable state when a page's resource throws", async () => {
    load.mockRejectedValue(new Error("boom"));
    renderAt("/page");
    await failed();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Go home" })).toBeInTheDocument();
    expect(console.error).toHaveBeenCalled();
  });

  // Its code: gone from the server after a release, or out of reach offline.
  // Each browser words it its own way. Trying again gets the same answer until
  // the app is loaded again.
  it.each([
    { message: "Failed to fetch dynamically imported module: /a.js", online: true },
    { message: "error loading dynamically imported module: /a.js", online: true },
    { message: "Importing a module script failed.", online: true },
    { message: "Unable to preload CSS for /a.css", online: true },
    { message: "Importing a module script failed.", online: false },
  ])("offers Reload when a page's code did not load ($message, online: $online)", async ({
    message,
    online,
  }) => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(online);
    load.mockRejectedValue(new TypeError(message));
    renderAt("/page");
    expect(await screen.findByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(online ? /updated/ : /offline/);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByText("This page stopped working.")).toBeNull();
  });

  it("runs the page again on Try again", async () => {
    load.mockRejectedValueOnce(new Error("boom")).mockResolvedValue("loaded");
    renderAt("/page");
    await failed();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.getByTestId("page")).toHaveTextContent("loaded"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("goes to the workspace home on Go home", async () => {
    load.mockRejectedValue(new Error("boom"));
    renderAt("/page");
    await failed();
    fireEvent.click(screen.getByRole("button", { name: "Go home" }));
    await waitFor(() => expect(screen.getByTestId("home")).toBeInTheDocument());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("goes to the home it was given, for pages outside the workspace", async () => {
    load.mockRejectedValue(new Error("boom"));
    renderAt("/page", "/");
    await failed();
    fireEvent.click(screen.getByRole("button", { name: "Go home" }));
    await waitFor(() => expect(screen.getByTestId("landing")).toBeInTheDocument());
    expect(screen.queryByTestId("home")).toBeNull();
  });

  it("runs the page again on Go home when the page is the home", async () => {
    load.mockRejectedValueOnce(new Error("boom")).mockResolvedValue("loaded");
    renderAt("/page", "/page");
    await failed();
    fireEvent.click(screen.getByRole("button", { name: "Go home" }));
    await waitFor(() => expect(screen.getByTestId("page")).toHaveTextContent("loaded"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("leaves the error state when the location changes some other way", async () => {
    load.mockRejectedValue(new Error("boom"));
    const history = renderAt("/page");
    await failed();
    history.set({ value: "/other" });
    await waitFor(() => expect(screen.getByTestId("other")).toBeInTheDocument());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
