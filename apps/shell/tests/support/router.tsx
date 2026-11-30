/**
 * A memory router for the component and site suites. Components that use the
 * router's hooks or its <A> links cannot mount without one.
 */

import { createMemoryHistory, MemoryRouter, type MemoryRouterProps, Route } from "@solidjs/router";
import { render } from "@solidjs/testing-library";
import type { JSX } from "solid-js";

/** A memory history that has navigated to `path`, so `back()` returns to "/". */
export function memoryHistoryAt(path: string) {
  const history = createMemoryHistory();
  history.set({ value: path });
  return history;
}

/**
 * Render `page` on a route that matches every path. With `path`, the router
 * starts there; without, it starts at "/". The result carries the history, to
 * read where the page navigated or to navigate it.
 */
export function renderRouted(page: () => JSX.Element, path?: string) {
  const history = path === undefined ? createMemoryHistory() : memoryHistoryAt(path);
  const result = render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={page} />
    </MemoryRouter>
  ));
  return { ...result, history };
}

/**
 * Render the `<Route>`s that `routes` returns, starting at `path`, with an
 * optional root layout around them.
 */
export function renderRoutes(
  path: string,
  routes: () => JSX.Element,
  root?: MemoryRouterProps["root"],
) {
  const history = memoryHistoryAt(path);
  const result = render(() => (
    <MemoryRouter history={history} root={root}>
      {routes()}
    </MemoryRouter>
  ));
  return { ...result, history };
}
