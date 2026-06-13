/**
 * The WorkspaceShell lock guard: an authed surface reached without an
 * in-memory content key (the locked state) routes to /unlock; with a key it
 * renders the workspace normally.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { clearContentKey, setContentKey } from "@/lib/crypto";

function renderAt(path: string, component: () => JSX.Element) {
  const history = createMemoryHistory();
  history.set({ value: path });
  const result = render(() => (
    <MemoryRouter history={history}>
      <Route path="*" component={component} />
    </MemoryRouter>
  ));
  return { ...result, history };
}

beforeEach(() => {
  (globalThis as { window?: object }).window ??= {};
  clearContentKey();
});

afterEach(() => clearContentKey());

describe("WorkspaceShell lock guard", () => {
  it("redirects to /unlock (preserving the return path) when there is no content key", async () => {
    const { history } = renderAt("/welcome", () => (
      <WorkspaceShell>
        <div>WORKSPACE CONTENT</div>
      </WorkspaceShell>
    ));
    await waitFor(() => expect(history.get()).toContain("/unlock"));
    expect(history.get()).toContain("return=");
    expect(screen.queryByText("WORKSPACE CONTENT")).toBeNull();
  });

  it("renders the workspace when the content key is present", () => {
    setContentKey(new Uint8Array(32));
    const { history } = renderAt("/welcome", () => (
      <WorkspaceShell>
        <div>WORKSPACE CONTENT</div>
      </WorkspaceShell>
    ));
    expect(screen.getByText("WORKSPACE CONTENT")).toBeInTheDocument();
    expect(history.get()).toBe("/welcome");
  });
});
