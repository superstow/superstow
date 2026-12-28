/**
 * The web idle lock, end to end in the component: after the chosen period with
 * no interaction the key is dropped and the user lands on the unlock screen
 * with a return path back to where they were.
 */

import { fireEvent } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebLockWatcher } from "@/components/chrome/WebLockWatcher";
import { NetworkError } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import {
  finishedImport,
  importRunning,
  resetImportRunForTest,
  startImport,
} from "@/lib/notes/import-run";
import { buildImportPlan } from "@/lib/notes/markdown-import";
import { registerEditorFlush } from "@/lib/notes/unsaved-edits";
import { sessionStore } from "@/lib/session";
import { doubtSession } from "@/lib/session/doubt";
import { createTabChannel, type TabSignal } from "@/lib/session/other-tabs";
import { useSessionNav } from "@/lib/session-nav";
import { applyIdleLockMinutes } from "@/lib/theme";
import { transport } from "@/lib/transport";
import type { Transport } from "@/lib/transport/types";
import { moveSharedKey, SEED_ACCOUNT_ID, seed, store } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { lockForTest, reloadForTest, unlockForTest } from "../../../support/unlock";

const MINUTE = 60_000;

/** Another tab of this browser. */
function otherTab() {
  const channel = createTabChannel();
  onTestFinished(() => channel.close());
  return channel;
}

function mountAt(path: string) {
  return renderRouted(() => <WebLockWatcher />, path).history;
}

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  localStorage.clear();
  await unlockForTest();
  vi.useFakeTimers();
});

afterEach(() => {
  resetImportRunForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
  sessionStore.signOut();
  lockForTest();
});

describe("WebLockWatcher", () => {
  it("locks after the period and returns to where the user was", async () => {
    applyIdleLockMinutes(5);
    const history = mountAt("/notes/n1");

    vi.advanceTimersByTime(4 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);

    // The router navigates in a transition, so let its microtasks run too.
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
    await vi.waitFor(() => expect(history.get()).toBe("/unlock?return=%2Fnotes%2Fn1&reason=idle"));
  });

  /** The lock time counts from the last activity in any tab: a tab left alone
   *  stays open while the person works in another, and with no tab in use it
   *  locks and wipes the key kept for a reload. */
  it.each([
    { name: "another tab is in use", otherTabActive: true, open: true },
    { name: "no tab is in use", otherTabActive: false, open: false },
  ])("when $name, this tab stays open and the kept key stays: $open", async ({
    otherTabActive,
    open,
  }) => {
    applyIdleLockMinutes(5);
    mountAt("/notes/n1");
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    // What another tab's activity does to the shared record.
    if (otherTabActive && store.kept) store.kept.lastActive = Date.now();
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(open);
    expect(store.kept !== null).toBe(open);
  });

  /** Lock, Forget this device and Sign out close the vault in every tab, a note
   *  on screen included, within moments and with no click there. A server that
   *  never answers the sign-out must not hold the key in memory meanwhile, and
   *  a lock heard while a sign-out saves what is open waits for that save, as
   *  every lock does. A new passphrase closes only the tabs on its account. */
  it.each<{
    readonly name: string;
    readonly signal: TabSignal;
    readonly lands: RegExp | null;
    readonly hangs?: true;
    readonly whileSaving?: TabSignal;
  }>([
    { name: "Lock vault", signal: { kind: "locked", reason: "locked" }, lands: /reason=locked$/ },
    {
      name: "Forget this device",
      signal: { kind: "locked", reason: "forgot" },
      lands: /reason=forgot$/,
    },
    {
      name: "A new passphrase",
      signal: { kind: "locked", reason: "passphrase", accountId: SEED_ACCOUNT_ID },
      lands: /reason=passphrase$/,
    },
    {
      name: "A new passphrase for another account",
      signal: { kind: "locked", reason: "passphrase", accountId: "ACRN-OTHER-0002" },
      lands: null,
    },
    { name: "Sign out", signal: { kind: "signed-out" }, lands: /^\/$/ },
    {
      name: "Sign out, with the server not answering,",
      signal: { kind: "signed-out" },
      lands: /^\/$/,
      hangs: true,
    },
    {
      name: "Sign out, with a lock heard while an open note saves,",
      signal: { kind: "signed-out" },
      lands: /^\/$/,
      whileSaving: { kind: "locked", reason: "locked" },
    },
  ])("$name in another tab closes this one: $lands", async ({
    signal,
    lands,
    hangs,
    whileSaving,
  }) => {
    if (hangs) {
      const never = () => new Promise<never>(() => undefined);
      const auth = transport.auth;
      (transport as { auth: Transport["auth"] }).auth = { ...auth, signOut: never };
      onTestFinished(() => {
        (transport as { auth: Transport["auth"] }).auth = auth;
      });
      vi.spyOn(transport.push, "remove").mockImplementation(never);
    }
    // A page that opened the kept key: signed in to the account, on the cookie.
    sessionStore.signIn(null, SEED_ACCOUNT_ID);
    let saved: (() => void) | undefined;
    if (whileSaving) {
      const saving = new Promise<void>((resolve) => (saved = resolve));
      onTestFinished(registerEditorFlush(() => saving));
    }
    const history = mountAt("/notes/n1");
    otherTab().tell(signal);
    if (lands === null) {
      await vi.advanceTimersByTimeAsync(1000);
      expect(transport.isUnlocked()).toBe(true);
      return;
    }
    if (whileSaving) {
      otherTab().tell(whileSaving);
      await vi.advanceTimersByTimeAsync(1000);
      // The note being saved still needs the key to seal what was typed.
      expect(transport.isUnlocked()).toBe(true);
      saved?.();
    }
    await vi.waitFor(() => expect(transport.isUnlocked()).toBe(false));
    expect(sessionStore.getStatus()).toBe("anonymous");
    await vi.waitFor(() => expect(history.get()).toMatch(lands));
  });

  /** A session ended elsewhere closes the vault here, as signing out does, but
   *  only once the server says it is gone: anything else that can go wrong
   *  leaves the person signed in. A tab whose own session ended, in a browser
   *  that still has another, goes alone and leaves the key kept there. */
  const GONE = new ApiErrorResponse(401, { code: "not_authenticated", message: "invalid session" });
  it.each<{
    readonly name: string;
    /** What the server says of this tab's bearer, and of the cookie. */
    readonly bearer?: Error | "live";
    readonly cookie: Error | "live";
    readonly open: boolean;
    readonly kept: boolean;
  }>([
    { name: "the session is gone", cookie: GONE, open: false, kept: false },
    {
      name: "the tab's own session and the browser's are gone",
      bearer: GONE,
      cookie: GONE,
      open: false,
      kept: false,
    },
    {
      name: "only the tab's own session is gone",
      bearer: GONE,
      cookie: "live",
      open: false,
      kept: true,
    },
    {
      name: "the tab's own session is gone and the browser's cannot be told",
      bearer: GONE,
      cookie: new NetworkError("/account", new TypeError("Failed to fetch")),
      open: false,
      kept: false,
    },
    { name: "the session is there", cookie: "live", open: true, kept: true },
    {
      name: "only the browser's other session is gone",
      bearer: "live",
      cookie: GONE,
      open: true,
      kept: true,
    },
    {
      name: "a proxy asks for its own password",
      cookie: new ApiErrorResponse(401, { code: "server_error", message: "HTTP 401" }),
      open: true,
      kept: true,
    },
    {
      name: "the server is failing",
      cookie: new ApiErrorResponse(503, { code: "server_error", message: "HTTP 503" }),
      open: true,
      kept: true,
    },
    {
      name: "there is no answer",
      cookie: new NetworkError("/account", new TypeError("Failed to fetch")),
      open: true,
      kept: true,
    },
  ])("in doubt, when $name, the vault stays open: $open", async ({
    bearer,
    cookie,
    open,
    kept,
  }) => {
    sessionStore.signIn(bearer ? "bearer-a" : null, SEED_ACCOUNT_ID);
    const account = await transport.account.get();
    vi.spyOn(transport.account, "get").mockImplementation(async (as) => {
      const named = as ? as.bearer : sessionStore.getBearer();
      const answer = named && bearer ? bearer : cookie;
      if (answer !== "live") throw answer;
      return account;
    });
    const history = mountAt("/notes/n1");
    doubtSession();
    await vi.advanceTimersByTimeAsync(1000);

    expect(transport.isUnlocked()).toBe(open);
    expect(sessionStore.getStatus()).toBe(open ? "authenticated" : "anonymous");
    expect(store.kept !== null).toBe(kept);
    expect(history.get()).toBe(open ? "/notes/n1" : "/signin?return=%2Fnotes%2Fn1&reason=ended");
  });

  /** A tab that heard nothing (frozen in the background, or a browser with no
   *  channel between tabs) locks once it sees the kept key gone, and says
   *  what that can mean. A sign-in to another account in another tab moves
   *  the session cookie to it: a tab that follows the cookie locks rather than
   *  send requests as that account, and a tab with a session of its own goes
   *  on. */
  it.each([
    { name: "wiped by another tab", other: false, bearer: false, lands: "elsewhere" },
    {
      name: "another account's, on a page that follows the cookie",
      other: true,
      bearer: false,
      lands: "account",
    },
    {
      name: "another account's, on a page with its own session",
      other: true,
      bearer: true,
      lands: null,
    },
  ])("when the key kept for a reload is $name, locks with reason $lands", async ({
    other,
    bearer,
    lands,
  }) => {
    if (bearer) sessionStore.signIn("bearer-a", SEED_ACCOUNT_ID);
    const history = mountAt("/notes/n1");
    store.kept = other ? { accountId: "ACRN-OTHER-0002", lastActive: Date.now() } : null;
    document.dispatchEvent(new Event("visibilitychange"));
    if (lands === null) {
      await vi.advanceTimersByTimeAsync(0);
      expect(transport.isUnlocked()).toBe(true);
      return;
    }
    await vi.waitFor(() => expect(transport.isUnlocked()).toBe(false));
    await vi.waitFor(() =>
      expect(history.get()).toBe(`/unlock?return=%2Fnotes%2Fn1&reason=${lands}`),
    );
  });

  /** A reload is not activity: the lock time runs on from the last activity
   *  before it, not from the page load. */
  it("counts a reloaded page's lock time from the last activity before the reload", async () => {
    applyIdleLockMinutes(5);
    vi.advanceTimersByTime(4 * MINUTE);
    reloadForTest();
    expect(await transport.resume({ accountId: SEED_ACCOUNT_ID, timeoutMs: 5 * MINUTE })).toBe(
      "resume",
    );
    mountAt("/notes/n1");
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
  });

  /** A disconnect or Re-secure on any page of the app (Settings, with no queue
   *  loaded) tells the other tabs the shared key moved, so an Undo already
   *  showing there goes. The account and version only, never the key. */
  it("tells the other tabs when a page here moves the shared key", async () => {
    sessionStore.signIn(null, SEED_ACCOUNT_ID);
    mountAt("/settings");
    const heard: TabSignal[] = [];
    otherTab().hear((signal) => heard.push(signal));
    moveSharedKey();
    await vi.waitFor(() =>
      expect(heard).toContainEqual({
        kind: "key-moved",
        accountId: SEED_ACCOUNT_ID,
        version: store.sharedKeyVersion,
      }),
    );
  });

  /// Forget this device in another tab locks this one at once, through the rail's
  /// Lock (open editors save first), and with no click here.
  it("locks when another tab forgets this device, as Lock vault does", async () => {
    let heard: (() => void) | undefined;
    const subscribe = vi.spyOn(transport, "onForgottenElsewhere").mockImplementation((l) => {
      heard = l;
      return () => {
        heard = undefined;
      };
    });
    const history = mountAt("/notes/n1");
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(transport.isUnlocked()).toBe(true);

    heard?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.isUnlocked()).toBe(false);
    await vi.waitFor(() =>
      expect(history.get()).toBe("/unlock?return=%2Fnotes%2Fn1&reason=forgot"),
    );
    subscribe.mockRestore();
  });

  it("stays open while the user is typing", () => {
    applyIdleLockMinutes(5);
    mountAt("/notes/n1");

    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(4 * MINUTE);
      fireEvent.keyDown(document, { key: "a" });
    }
    expect(transport.isUnlocked()).toBe(true);
  });

  /** An import can run longer than the period without a click. Locking under it
   *  stopped 823 of 2000 notes in and lost the result. */
  it("stays open while an import runs, and counts again once it ends", async () => {
    applyIdleLockMinutes(5);
    // A create that answers only when told to: the import runs until then.
    let answer!: () => void;
    vi.spyOn(transport.notes, "createNote").mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ note_id: "n-imported" } as never);
        }),
    );
    const run = startImport({
      plan: buildImportPlan([{ path: "a.md", text: "A" }]),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    mountAt("/settings");

    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);

    answer();
    await run;
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
  });

  /** The key kept for a reload counts from the same activity: a reload just
   *  after a long import opens without the passphrase. */
  it("keeps the key for a reload while an import runs", async () => {
    applyIdleLockMinutes(5);
    let answer!: () => void;
    vi.spyOn(transport.notes, "createNote").mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ note_id: "n-imported" } as never);
        }),
    );
    const run = startImport({
      plan: buildImportPlan([{ path: "a.md", text: "A" }]),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    mountAt("/settings");

    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    answer();
    await run;

    reloadForTest();
    expect(await transport.resume({ accountId: SEED_ACCOUNT_ID, timeoutMs: 5 * MINUTE })).toBe(
      "resume",
    );
  });

  /** Held off for ever by an import stuck offline, an unattended device would
   *  stay open. It locks after the period, and the import keeps its result. */
  it("locks after the period while an import only waits for the network", async () => {
    applyIdleLockMinutes(5);
    vi.spyOn(transport.notes, "createNote").mockRejectedValue(
      new NetworkError("/notes", new TypeError("Failed to fetch")),
    );
    const run = startImport({
      plan: buildImportPlan([{ path: "a.md", text: "A" }]),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    mountAt("/settings");

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);
    await vi.advanceTimersByTimeAsync(MINUTE + 15_000);
    expect(transport.isUnlocked()).toBe(false);
    await run;
    expect(importRunning()).toBe(false);
    expect(finishedImport()?.locked).toBe(true);
  });

  it("still locks at once on Lock vault while an import runs", async () => {
    vi.spyOn(transport.notes, "createNote").mockImplementation(() => new Promise(() => {}));
    void startImport({
      plan: buildImportPlan([{ path: "a.md", text: "A" }]),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    let lock!: () => void;
    renderRouted(() => {
      lock = useSessionNav().lockVault;
      return <WebLockWatcher />;
    }, "/settings");
    lock();
    await vi.advanceTimersByTimeAsync(0);
    expect(transport.isUnlocked()).toBe(false);
    expect(importRunning()).toBe(false);
  });

  it("never locks when the period is never", () => {
    applyIdleLockMinutes(null);
    mountAt("/notes/n1");
    vi.advanceTimersByTime(24 * 60 * MINUTE);
    expect(transport.isUnlocked()).toBe(true);
  });
});
