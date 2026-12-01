/**
 * Settings, Notifications: Web Push for this device, turned on only from its
 * button, with a line for each reason it cannot work here.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushStatus, PushSubscriptionRequest } from "@/lib/api/types";
import { installPushBrowser, removePushBrowser, SERVER_KEY } from "../../../support/push-browser";

let status: PushStatus;
const push = {
  status: vi.fn(async () => status),
  save: vi.fn(
    async (body: PushSubscriptionRequest): Promise<PushStatus> => ({
      ...status,
      subscribed: true,
      waiting: body.waiting,
      landed: body.landed,
    }),
  ),
  remove: vi.fn(async () => undefined),
  test: vi.fn(async () => undefined),
};

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return { ...actual, transport: { ...actual.transport, push } };
});

const { NotificationsCard } = await import("@/components/account/NotificationsCard");
const { sessionStore } = await import("@/lib/session");
const { getPushAccount } = await import("@/lib/theme");

const OFF: PushStatus = {
  available: true,
  public_key: SERVER_KEY,
  subscribed: false,
  waiting: true,
  landed: true,
};

beforeEach(() => {
  localStorage.clear();
  status = OFF;
  for (const fn of Object.values(push)) fn.mockClear();
  sessionStore.signIn("bearer", "ACCT-1");
});

afterEach(() => {
  removePushBrowser();
  sessionStore.signOut();
});

const turnOn = () => screen.findByRole("button", { name: "Turn on for this device" });

describe("NotificationsCard", () => {
  it("asks for nothing on load, and turns on from its button with both switches on", async () => {
    const browser = installPushBrowser();
    render(() => <NotificationsCard />);
    const button = await turnOn();
    expect(browser.requestPermission).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(browser.requestPermission).toHaveBeenCalledTimes(1);

    expect(await screen.findByText("On for this device")).toBeInTheDocument();
    expect(push.save).toHaveBeenCalledWith({
      endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
      keys: { p256dh: "p256dh-1", auth: "auth-1" },
      waiting: true,
      landed: true,
    });
    expect(screen.getByRole("switch", { name: "Waiting for review" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Saved without review" })).toBeChecked();
    expect(getPushAccount()).toBe("ACCT-1");
  });

  it.each([
    {
      why: "an iPhone in Safari, not the Home Screen app",
      setup: () => vi.stubGlobal("navigator", { ...navigator, userAgent: "iPhone OS 17_4" }),
      says: /Add to Home Screen/,
    },
    { why: "a browser without push", setup: () => undefined, says: /cannot show notifications/ },
    {
      why: "notifications blocked for the site",
      setup: () => installPushBrowser({ permission: "denied" }),
      says: /blocked for Superstow/,
    },
    {
      why: "a server without a key",
      setup: () => {
        installPushBrowser();
        status = { ...OFF, available: false, public_key: null };
      },
      says: /not set up on this server/,
    },
  ])("says so, with no button, for $why", async ({ setup, says }) => {
    setup();
    render(() => <NotificationsCard />);
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Turn on for this device" })).toBeNull();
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
    expect(push.save).not.toHaveBeenCalled();
    expect(getPushAccount()).toBeNull();
  });

  it("says when the browser could not subscribe", async () => {
    installPushBrowser({ subscribeFails: true });
    render(() => <NotificationsCard />);
    fireEvent.click(await turnOn());
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not set up notifications/);
    expect(push.save).not.toHaveBeenCalled();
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
    browser.hold(SERVER_KEY);
    status = { ...OFF, subscribed: true };
    render(() => <NotificationsCard />);

    fireEvent.click(await screen.findByRole("button", { name: "Send a test" }));
    expect(await screen.findByRole("status")).toHaveTextContent(/Sent/);
    expect(push.test).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("switch", { name: "Saved without review" }));
    await waitFor(() =>
      expect(push.save).toHaveBeenLastCalledWith(
        expect.objectContaining({ waiting: true, landed: false }),
      ),
    );
    expect(screen.getByRole("switch", { name: "Saved without review" })).not.toBeChecked();

    const held = browser.held();
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    expect(await turnOn()).toBeInTheDocument();
    expect(push.remove).toHaveBeenCalledTimes(1);
    expect(held?.unsubscribe).toHaveBeenCalled();
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });
});
