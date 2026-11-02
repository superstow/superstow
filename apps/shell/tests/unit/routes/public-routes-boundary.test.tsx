/**
 * The pages outside the workspace have their own error boundary. A failure there
 * leaves a way out that a signed-out visitor can use: the public site, not the
 * workspace, which would only send them through unlock and sign-in.
 */

import { createMemoryHistory, MemoryRouter, Route, type RouteSectionProps } from "@solidjs/router";
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SITE_HOME } from "@/lib/routes";
import SiteRoutes from "@/routes/(site)";
import SigninRoute from "@/routes/signin";
import SignupRoute from "@/routes/signup";
import UnlockRoute from "@/routes/unlock";

const boom = (): JSX.Element => {
  throw new Error("boom");
};

vi.mock("@/components/auth/WebSigninScreen", () => ({ default: () => boom() }));
vi.mock("@/components/signup/WebSignupScreen", () => ({ default: () => boom() }));
vi.mock("@/components/auth/WebUnlockScreen", () => ({ default: () => boom() }));

const SitePage = () => (
  <SiteRoutes {...({} as RouteSectionProps)}>
    <>{boom()}</>
  </SiteRoutes>
);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("routes outside the workspace", () => {
  it.each([
    ["signin", SigninRoute],
    ["signup", SignupRoute],
    ["unlock", UnlockRoute],
    ["a public page", SitePage],
  ])("%s shows a recoverable state, and Go home leads to the public site", async (_, page) => {
    const history = createMemoryHistory();
    history.set({ value: "/page" });
    render(() => (
      <MemoryRouter history={history}>
        <Route path="/page" component={page} />
        <Route path={SITE_HOME} component={() => <p data-testid="landing">landing</p>} />
      </MemoryRouter>
    ));
    await screen.findByText("This page stopped working.");
    fireEvent.click(screen.getByRole("button", { name: "Go home" }));
    await waitFor(() => expect(screen.getByTestId("landing")).toBeInTheDocument());
  });
});
