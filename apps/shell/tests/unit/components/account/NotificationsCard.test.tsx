/**
 * Settings, Notifications: Web Push for this device, turned on only from its
 * button, with a line for each reason it cannot work here. Run over the fake
 * transport, which keeps subscriptions per session as the server does.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsCard } from "@/components/account/NotificationsCard";
import { resyncPush } from "@/lib/push/push";
import { sessionStore } from "@/lib/session";
import { getPushAccount } from "@/lib/theme";
import { transport } from "@/lib/transport";
import {
  FAKE_PUSH_KEY,
  SEED_ACCOUNT_ID,
  SEED_KDF_PARAMS,
  SEED_PASSPHRASE,
  seed,
  store,
} from "../../../support/fake-transport";
import { installPushBrowser, removePushBrowser } from "../../../support/push-browser";

beforeEach(() => {
  seed();
  localStorage.clear();
  sessionStore.signIn("bearer", SEED_ACCOUNT_ID);
});

afterEach(() => {
  vi.restoreAllMocks();
  removePushBrowser();
  sessionStore.signOut();
});

/** Another server key a browser can subscribe with. */
const OTHER_KEY =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";

const turnOn = () => screen.findByRole("button", { name: "Turn on for this device" });
const mine = () => store.push.subscriptions.get(store.push.session);

describe("NotificationsCard", () => {
  it("asks for nothing on load, and turns on from its button with both switches on", async () => {
    const browser = installPushBrowser();
    render(() => <NotificationsCard />);
    const button = await turnOn();
    expect(browser.requestPermission).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(browser.requestPermission).toHaveBeenCalledTimes(1);

    expect(await screen.findByText("On for this device")).toBeInTheDocument();
    expect(mine()).toEqual({
      endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
      waiting: true,
      landed: true,
    });
    expect(screen.getByRole("switch", { name: "Waiting for review" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Saved without review" })).toBeChecked();
    expect(getPushAccount()).toBe(SEED_ACCOUNT_ID);
  });

  it.each([
    {
      why: "an iPhone in Safari, not the Home Screen app",
      setup: () => vi.stubGlobal("navigator", { ...navigator, userAgent: "iPhone OS 17_4" }),
      says: /work only in Superstow added to your Home Screen/,
      hints: true,
    },
    {
      why: "a browser without push",
      setup: () => undefined,
      says: /cannot show notifications/,
      hints: true,
    },
    {
      why: "notifications blocked for the site",
      setup: () => installPushBrowser({ permission: "denied" }),
      says: /blocked for Superstow/,
      hints: true,
    },
    {
      why: "a server without a key",
      setup: () => {
        installPushBrowser();
        store.push.available = false;
      },
      says: /not set up on this server/,
      hints: false,
    },
    {
      why: "a browser without push on a server without a key",
      setup: () => {
        store.push.available = false;
      },
      says: /cannot show notifications/,
      hints: false,
    },
  ])("says so, with no button, for $why", async ({ setup, says, hints }) => {
    setup();
    render(() => <NotificationsCard />);
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Turn on for this device" })).toBeNull();
    // Where notifications work: only where this server sends them. The fake
    // server answers without timers, so one macrotask lets its answer land.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(Boolean(screen.queryByText("Where notifications work"))).toBe(hints);
  });

  it.each([
    { answer: "denied" as const, shows: /blocked for Superstow/ },
    { answer: "default" as const, shows: null },
  ])("stays off when the prompt answers $answer", async ({ answer, shows }) => {
    const browser = installPushBrowser({ answer });
    render(() => <NotificationsCard />);
    fireEvent.click(await turnOn());
    await waitFor(() => expect(browser.requestPermission).toHaveBeenCalled());
    if (shows) expect(await screen.findByText(shows)).toBeInTheDocument();
    expect(mine()).toBeUndefined();
    expect(getPushAccount()).toBeNull();
  });

  it.each([
    {
      why: "subscribing aborts (push turned off, or the push service unreachable)",
      error: new DOMException("Registration failed - push service error", "AbortError"),
      pushService: true,
    },
    {
      why: "the rejection names the push service",
      error: new DOMException("The push service is not available", "UnknownError"),
      pushService: true,
    },
    {
      why: "subscribing aborts while the device is offline",
      error: new DOMException("Registration failed - push service error", "AbortError"),
      offline: true,
      pushService: false,
    },
    {
      why: "the browser refused for another reason",
      error: new DOMException("Subscription failed", "InvalidStateError"),
      pushService: false,
    },
    { why: "the rejection is not an error object", error: "refused", pushService: false },
  ])("says why it could not subscribe when $why", async ({ error, offline, pushService }) => {
    if (offline) vi.spyOn(Navigator.prototype, "onLine", "get").mockReturnValue(false);
    installPushBrowser({ subscribeFails: error });
    render(() => <NotificationsCard />);
    fireEvent.click(await turnOn());
    const alert = await screen.findByRole("alert");
    // The push-messaging setting comes first either way: it is the fix in a
    // browser that turns push off.
    expect(alert).toHaveTextContent(
      /^This browser could not set up notifications\. If it has a setting for push messaging/,
    );
    if (pushService) expect(alert).toHaveTextContent(/reach its push service/);
    else expect(alert).not.toHaveTextContent(/push service/);
    expect(mine()).toBeUndefined();
  });

  it("switches to a waiting new version first, since an old one may show nothing", async () => {
    const browser = installPushBrowser({ waitingWorker: true });
    render(() => <NotificationsCard />);
    fireEvent.click(await turnOn());
    expect(await screen.findByText(/Updating Superstow first/)).toBeInTheDocument();
    expect(browser.postMessage).toHaveBeenCalledWith("skip-waiting");
    expect(browser.subscribe).not.toHaveBeenCalled();
  });

  it("while on: sends a test, saves each switch, and turns off", async () => {
    const browser = installPushBrowser({ permission: "granted" });
    const held = browser.hold(FAKE_PUSH_KEY);
    store.push.subscriptions.set(store.push.session, {
      endpoint: held.endpoint,
      waiting: true,
      landed: true,
    });
    render(() => <NotificationsCard />);

    fireEvent.click(await screen.findByRole("button", { name: "Send a test" }));
    expect(await screen.findByRole("status")).toHaveTextContent(/Sent/);
    expect(store.push.tests).toBe(1);

    fireEvent.click(screen.getByRole("switch", { name: "Saved without review" }));
    await waitFor(() => expect(mine()?.landed).toBe(false));
    expect(mine()?.waiting).toBe(true);
    expect(screen.getByRole("switch", { name: "Saved without review" })).not.toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(await turnOn()).toBeInTheDocument();
    expect(mine()).toBeUndefined();
    expect(held.unsubscribe).toHaveBeenCalled();
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });

  it.each([
    { what: "the server keeps the device's row", lose: () => undefined },
    {
      what: "the server lost the row (signed out elsewhere, or the session expired)",
      lose: () => store.push.subscriptions.clear(),
    },
    {
      what: "the server's key changed, so the device subscribes afresh",
      lose: () => {
        store.push.publicKey = OTHER_KEY;
      },
    },
  ])("keeps a switch turned off through a lock and unlock when $what", async ({ lose }) => {
    installPushBrowser();
    render(() => <NotificationsCard />);
    fireEvent.click(await turnOn());
    fireEvent.click(await screen.findByRole("switch", { name: "Saved without review" }));
    await waitFor(() => expect(mine()?.landed).toBe(false));
    cleanup();
    lose();

    // An unlock signs the device in as a new session and sends its
    // subscription again.
    transport.lock();
    await transport.unlock({
      passphrase: SEED_PASSPHRASE,
      accountId: SEED_ACCOUNT_ID,
      kdfParams: SEED_KDF_PARAMS,
    });
    await resyncPush(SEED_ACCOUNT_ID);

    render(() => <NotificationsCard />);
    expect(await screen.findByText("On for this device")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Saved without review" })).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "Waiting for review" })).toBeChecked();
  });
});
