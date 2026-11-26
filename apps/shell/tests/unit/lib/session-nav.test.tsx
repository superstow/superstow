/**
 * The vault-closing navigation shared by every authed route.
 *
 * Two things are worth pinning down. First, the deliberate control really does
 * drop the key rather than only navigating — a "Lock vault" button that left
 * the key in memory would be a lie, and the tab could keep opening notes. Second, it carries `?return=`, so unlocking puts the user back on
 * the note they were reading; that behaviour used to belong to the idle lock
 * alone, and the difference was invisible until you tried it.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { finishedImport, resetImportRunForTest, startImport } from "@/lib/notes/import-run";
import { buildImportPlan } from "@/lib/notes/markdown-import";
import { sessionStore } from "@/lib/session";
import { useSessionNav } from "@/lib/session-nav";
import { transport } from "@/lib/transport";
import { seed } from "../../support/fake-transport";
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
  seed();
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

  it("lockVault keeps a finished import to show once unlocked", async () => {
    resetImportRunForTest();
    const plan = buildImportPlan([{ path: "a.md", text: "A" }]);
    await startImport(
      { plan, sourceName: "vault", manifest: null, hidden: 0 },
      { accountId: "ACRN-A" },
    );
    const { nav } = navAt("/settings");
    nav.lockVault();
    expect(finishedImport("ACRN-A")?.result.created).toBe(1);
    resetImportRunForTest();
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
