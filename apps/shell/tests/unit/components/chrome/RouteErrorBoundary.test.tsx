/**
 * A page that throws, usually a resource read in its render, must leave the app
 * recoverable: a message, a retry that really runs the page again, and a way out.
 */

import { createMemoryHistory, MemoryRouter, Route, useNavigate } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createResource, type JSX, Suspense } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { WORKSPACE_HOME } from "@/lib/routes";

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
  const history = createMemoryHistory();
  history.set({ value: path });
  render(() => (
    <MemoryRouter
      history={history}
      root={(props) => (
        <RouteErrorBoundary home={home}>
          <Suspense>{props.children}</Suspense>
        </RouteErrorBoundary>
      )}
    >
      <Route path="/page" component={Page} />
      <Route path="/other" component={() => <p data-testid="other">other</p>} />
      <Route path={WORKSPACE_HOME} component={() => <p data-testid="home">home</p>} />
      <Route path="/" component={() => <p data-testid="landing">landing</p>} />
    </MemoryRouter>
  ));
  return history;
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
