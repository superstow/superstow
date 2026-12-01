/**
 * This device's push subscription outside the Settings card: sent again after
 * an unlock, dropped at sign-out, and its notifications cleared once the page
 * they lead to is open.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushStatus } from "@/lib/api/types";
import { installPushBrowser, removePushBrowser, SERVER_KEY } from "../../../support/push-browser";

let status: PushStatus;
const push = {
  status: vi.fn(async () => status),
  save: vi.fn(async () => status),
  remove: vi.fn(async () => undefined),
  test: vi.fn(async () => undefined),
};
const signOut = vi.fn(async () => undefined);

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return {
    ...actual,
    transport: { ...actual.transport, push, auth: { ...actual.transport.auth, signOut } },
  };
});

const { closePushNotifications, resyncPush } = await import("@/lib/push/push");
const { signOutOfServer } = await import("@/lib/session");
const { applyPushAccount, getPushAccount } = await import("@/lib/theme");

const OTHER_KEY =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";

beforeEach(() => {
  localStorage.clear();
  status = {
    available: true,
    public_key: SERVER_KEY,
    subscribed: false,
    waiting: true,
    landed: false,
  };
  for (const fn of [...Object.values(push), signOut]) fn.mockClear();
});

afterEach(removePushBrowser);

describe("resyncPush, after an unlock", () => {
  it("sends the subscription again, with the switches the server holds, without asking", async () => {
    const browser = installPushBrowser({ permission: "granted" });
    const held = browser.hold(SERVER_KEY);
    applyPushAccount("ACCT-1");
    await resyncPush("ACCT-1");
    expect(push.save).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: held.endpoint, waiting: true, landed: false }),
    );
    expect(browser.subscribe).not.toHaveBeenCalled();
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });

  it("subscribes again, without asking, when the server's key changed", async () => {
    const browser = installPushBrowser({ permission: "granted" });
    const old = browser.hold(OTHER_KEY);
    applyPushAccount("ACCT-1");
    await resyncPush("ACCT-1");
    expect(old.unsubscribe).toHaveBeenCalled();
    expect(browser.subscribe).toHaveBeenCalledTimes(1);
    expect(push.save).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: browser.held()?.endpoint }),
    );
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });

  it.each([
    { why: "it was turned on for another account", account: "ACCT-2", permission: "granted" },
    { why: "permission was taken back", account: "ACCT-1", permission: "denied" },
  ] as const)("does nothing when $why", async ({ account, permission }) => {
    const browser = installPushBrowser({ permission });
    browser.hold(SERVER_KEY);
    applyPushAccount(account);
    await resyncPush("ACCT-1");
    expect(push.status).not.toHaveBeenCalled();
    expect(push.save).not.toHaveBeenCalled();
  });
});

describe("signing out", () => {
  it("removes the subscription and forgets it was on, so the next person starts off", async () => {
    const browser = installPushBrowser({ permission: "granted" });
    const held = browser.hold(SERVER_KEY);
    applyPushAccount("ACCT-1");
    await signOutOfServer();
    expect(push.remove).toHaveBeenCalledTimes(1);
    expect(held.unsubscribe).toHaveBeenCalled();
    expect(getPushAccount()).toBeNull();
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});

describe("closePushNotifications", () => {
  it("closes the notifications of the page that opened, and no others", async () => {
    const browser = installPushBrowser({ permission: "granted" });
    const waiting = browser.show("waiting-pair_a");
    const landed = browser.show("landed-pair_a-1900000000000");
    const test = browser.show("test");
    await closePushNotifications("waiting");
    expect(waiting.close).toHaveBeenCalled();
    expect(landed.close).not.toHaveBeenCalled();
    expect(test.close).not.toHaveBeenCalled();
    await closePushNotifications("landed");
    expect(landed.close).toHaveBeenCalled();
  });
});
