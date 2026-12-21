/**
 * The lock guard. A page load within the lock time opens the key kept on this
 * device and stays in the app; otherwise it builds `/unlock?return=<here>` from
 * the location. A `?return=` is sent to the server with whatever the unlock page
 * requests, so a bridge's approval secret must not be in it, even if the
 * location still held one.
 */

import { Route } from "@solidjs/router";
import { screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";
import { sessionStore } from "@/lib/session";
import { applyIdleLockMinutes } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { store } from "../../../support/fake-transport";
import { renderRoutes } from "../../../support/router";
import { reloadForTest, unlockForTest } from "../../../support/unlock";

const Locked = () => (
  <WorkspaceShell sidebar={null} onLockVault={() => {}}>
    <p>Settings page</p>
  </WorkspaceShell>
);

afterEach(() => {
  localStorage.clear();
  sessionStore.signOut();
});

async function guardFrom(url: string): Promise<string> {
  const { history } = renderRoutes(url, () => (
    <>
      <Route path="/connect" component={Locked} />
      <Route path="/settings" component={Locked} />
      <Route path="/unlock" component={() => null} />
    </>
  ));
  await waitFor(() => expect(history.get()).toContain("/unlock?return="));
  return decodeURIComponent(history.get());
}

describe("the lock guard's return address", () => {
  it("leaves out a bridge's secret", async () => {
    const landed = await guardFrom("/connect?code=KG48S-00QZX#s=7K3QZM9XWD4TPV2R");
    expect(landed).toBe("/unlock?return=/connect?code=KG48S-00QZX");
  });

  it("keeps a link to a section", async () => {
    expect(await guardFrom("/settings#plan")).toBe("/unlock?return=/settings#plan");
  });
});

describe("a reload", () => {
  it("within the lock time lands in the app, signed in", async () => {
    await unlockForTest();
    reloadForTest();
    const { history } = renderRoutes("/settings", () => (
      <>
        <Route path="/settings" component={Locked} />
        <Route path="/unlock" component={() => null} />
      </>
    ));
    expect(await screen.findByText("Settings page")).toBeInTheDocument();
    expect(history.get()).toBe("/settings");
    expect(transport.isUnlocked()).toBe(true);
    expect(sessionStore.getStatus()).toBe("authenticated");
  });

  it("with no server session wipes the kept key", async () => {
    await unlockForTest();
    reloadForTest();
    store.account = null;
    await guardFrom("/settings");
    expect(store.kept).toBeNull();
  });

  it("after the lock time asks for the passphrase, and says why", async () => {
    applyIdleLockMinutes(5);
    await unlockForTest();
    reloadForTest();
    const later = Date.now() + 5 * 60_000;
    const now = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      expect(await guardFrom("/settings")).toBe("/unlock?return=/settings&reason=reload");
    } finally {
      now.mockRestore();
    }
    expect(transport.isUnlocked()).toBe(false);
  });
});
