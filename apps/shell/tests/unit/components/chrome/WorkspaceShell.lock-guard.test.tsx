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
import { _loadFromHistoryForTests } from "@/lib/auth/tab-lock";
import { endSession, sessionStore } from "@/lib/session";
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

  /** The lock screen says why, whether the lock time passed while the page was
   *  gone or the page locked itself and is opened again (Back, an app link).
   *  One that locked itself goes back to where it locked, however far Back
   *  went while the lock screen showed. A page load that is not Back (a
   *  bookmark, a typed address, a notification) goes where it was asked to,
   *  and so does a lock that was another account's. */
  const idleLockedThenLoaded = async () => {
    endSession({ keepImport: true, idle: true, reason: "idle", page: "/connect" });
    store.kept = null;
    reloadForTest();
  };
  it.each<{
    readonly name: string;
    readonly before: () => Promise<void>;
    readonly says: string | null;
    readonly returns: string;
  }>([
    {
      name: "after the lock time",
      before: async () => {
        reloadForTest();
        vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000);
      },
      says: "reload",
      returns: "/settings",
    },
    {
      name: "on a page that idle-locked while another tab was in use",
      before: async () =>
        endSession({ keepImport: true, idle: true, reason: "idle", page: "/connect" }),
      says: "idle",
      returns: "/connect",
    },
    {
      // Back from the lock screen past a page of the site reaches the older
      // app page as a fresh page load, which keeps nothing in memory.
      name: "on a page that idle-locked, reached again by Back as a page load",
      before: async () => {
        await idleLockedThenLoaded();
        _loadFromHistoryForTests(true);
      },
      says: "idle",
      returns: "/connect",
    },
    {
      name: "on a page that idle-locked, then a bookmark or typed address",
      before: async () => {
        await idleLockedThenLoaded();
        _loadFromHistoryForTests(false);
      },
      says: null,
      returns: "/settings",
    },
    {
      name: "on a page that idle-locked, reached by Back with another account signed in",
      before: async () => {
        await idleLockedThenLoaded();
        _loadFromHistoryForTests(true);
        if (store.account) store.account = { ...store.account, account_id: "ACRN-OTHER-0002" };
      },
      says: null,
      returns: "/settings",
    },
  ])("$name asks for the passphrase, and says why", async ({ before, says, returns }) => {
    applyIdleLockMinutes(5);
    await unlockForTest();
    await before();
    try {
      expect(await guardFrom("/settings")).toBe(
        `/unlock?return=${returns}${says ? `&reason=${says}` : ""}`,
      );
    } finally {
      vi.restoreAllMocks();
      _loadFromHistoryForTests(null);
    }
    expect(transport.isUnlocked()).toBe(false);
  });
});
