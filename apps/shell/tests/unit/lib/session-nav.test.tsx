/**
 * The vault-closing navigation shared by every authed route.
 *
 * Two things are worth pinning down. First, the deliberate control really does
 * drop the key rather than only navigating — a "Lock vault" button that left
 * the key in memory would be a lie, and the engine would keep serving
 * plaintext. Second, it carries `?return=`, so unlocking puts the user back on
 * the note they were reading; that behaviour used to belong to the idle lock
 * alone, and the difference was invisible until you tried it.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionStore } from "@/lib/session";
import { useSessionNav } from "@/lib/session-nav";
import { transport } from "@/lib/transport";
import { install } from "../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../support/unlock";

/** Mount the hook at `path` and hand back its callbacks plus the history. */
function navAt(path: string) {
  const history = createMemoryHistory();
  history.set({ value: path });
  let nav!: ReturnType<typeof useSessionNav>;
  render(() => (
    <MemoryRouter history={history}>
      <Route
        path="*"
        component={() => {
          nav = useSessionNav();
          return null;
        }}
      />
    </MemoryRouter>
  ));
  return { nav, history };
}

beforeEach(async () => {
  sessionStore.signOut();
  install();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("useSessionNav", () => {
  it("lockVault drops the key, not just the screen", () => {
    expect(transport.isUnlocked()).toBe(true);
    const { nav } = navAt("/notes/note-001");
    nav.lockVault();
    expect(transport.isUnlocked()).toBe(false);
    expect(sessionStore.getStatus()).not.toBe("authenticated");
  });

  it("lockVault returns the user to where they were", async () => {
    const { nav, history } = navAt("/reviewing?filter=pending");
    nav.lockVault();
    // Router navigation settles a tick later, so this has to be awaited.
    await waitFor(() =>
      expect(history.get()).toBe("/unlock?return=%2Freviewing%3Ffilter%3Dpending"),
    );
  });

  it("onUnauthorized lands on the same place, so a raced idle lock is not a worse outcome", async () => {
    const { nav, history } = navAt("/notes/note-001");
    nav.onUnauthorized();
    await waitFor(() => expect(history.get()).toBe("/unlock?return=%2Fnotes%2Fnote-001"));
  });
});
