/**
 * The vault-closing navigation shared by every authed route.
 *
 * Two things are worth pinning down. First, the deliberate control really does
 * drop the key rather than only navigating — a "Lock vault" button that left
 * the key in memory would be a lie, and the tab could keep opening notes. Second, it carries `?return=`, so unlocking puts the user back on
 * the note they were reading; that behaviour used to belong to the idle lock
 * alone, and the difference was invisible until you tried it.
 */

import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ForgetDeviceCard } from "@/components/account/ForgetDeviceCard";
import { finishedImport, resetImportRunForTest, startImport } from "@/lib/notes/import-run";
import { buildImportPlan } from "@/lib/notes/markdown-import";
import { registerEditorFlush } from "@/lib/notes/unsaved-edits";
import { sessionStore } from "@/lib/session";
import { createTabChannel, type TabSignal } from "@/lib/session/other-tabs";
import { useSessionNav } from "@/lib/session-nav";
import { transport } from "@/lib/transport";
import { seed, store } from "../../support/fake-transport";
import { renderRouted } from "../../support/router";
import { lockForTest, unlockForTest } from "../../support/unlock";

/** Mount the hook at `path` and hand back its callbacks plus the history. */
function navAt(path: string) {
  let nav!: ReturnType<typeof useSessionNav>;
  const { history } = renderRouted(() => {
    nav = useSessionNav();
    return null;
  }, path);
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

  /** Open editors may take seconds to save. The key kept for a reload goes at
   *  the click, so a tab closed while they save does not leave it on disk, and
   *  the other tabs are told at the click too, so they close without waiting. */
  it.each<{ readonly name: string; readonly act: () => void; readonly told: TabSignal }>([
    {
      name: "lockVault",
      act: () => navAt("/notes/note-001").nav.lockVault(),
      told: { kind: "locked", reason: "locked" },
    },
    {
      name: "signOut",
      act: () => void navAt("/notes/note-001").nav.signOut(),
      told: { kind: "signed-out" },
    },
    {
      name: "Forget this device",
      told: { kind: "locked", reason: "forgot" },
      act: () => {
        // The fake server keeps no device record to forget.
        const forget = vi.spyOn(transport, "forgetDevice").mockResolvedValue();
        onTestFinished(() => forget.mockRestore());
        renderRouted(() => <ForgetDeviceCard />, "/settings");
        fireEvent.click(screen.getByRole("button", { name: "Forget this device" }));
        fireEvent.click(screen.getByRole("button", { name: "Forget and lock" }));
      },
    },
  ])("$name wipes the kept key and tells the other tabs before open editors finish saving", async ({
    act,
    told,
  }) => {
    const otherTab = createTabChannel();
    onTestFinished(() => otherTab.close());
    const heard: TabSignal[] = [];
    otherTab.hear((signal) => heard.push(signal));
    let saved!: () => void;
    const stop = registerEditorFlush(() => new Promise<void>((resolve) => (saved = resolve)));
    expect(store.kept).not.toBeNull();
    act();
    expect(store.kept).toBeNull();
    // Well inside the editors' wait.
    await waitFor(() => expect(heard).toEqual([told]), { timeout: 1000 });
    saved();
    stop();
    await waitFor(() => expect(transport.isUnlocked()).toBe(false));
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
      expect(history.get()).toBe("/unlock?return=%2Freviewing%3Ffilter%3Dpending&reason=locked"),
    );
  });

  it("onUnauthorized lands on the same place, so a raced idle lock is not a worse outcome", async () => {
    const { nav, history } = navAt("/notes/note-001");
    nav.onUnauthorized();
    await waitFor(() => expect(history.get()).toBe("/unlock?return=%2Fnotes%2Fnote-001"));
  });
});
