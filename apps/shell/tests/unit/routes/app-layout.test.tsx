/**
 * A page that fails takes only itself down. The explorer and top bar around it
 * stay, so the way out is still on screen, and a failure in the chrome's own
 * background reads never reaches the page's error state.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import { createResource } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import AppLayout from "@/routes/(app)";
import { seed } from "../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../support/unlock";

function FailingPage() {
  const [data] = createResource(() => Promise.reject<string>(new Error("boom")));
  return <p>{data()}</p>;
}

beforeEach(async () => {
  sessionStore.signOut();
  lockForTest();
  seed();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  await unlockForTest();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
  vi.restoreAllMocks();
});

describe("the workspace layout", () => {
  it("shows a failing page's error inside the shell, with the explorer still there", async () => {
    const history = createMemoryHistory();
    history.set({ value: "/failing" });
    render(() => (
      <MemoryRouter history={history}>
        <Route path="/" component={AppLayout}>
          <Route path="/failing" component={FailingPage} />
        </Route>
      </MemoryRouter>
    ));

    await screen.findByText("This page stopped working.", {}, { timeout: 5000 });
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 5000,
    });
  });
});
