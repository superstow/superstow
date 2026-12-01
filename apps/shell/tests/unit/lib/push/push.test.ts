/**
 * This device's push subscription outside the Settings card: sent again after
 * an unlock, dropped at sign-out, and its notifications cleared once the page
 * they lead to is open. Run over the fake transport, which keeps
 * subscriptions per session as the server does.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePushNotifications, resyncPush } from "@/lib/push/push";
import { signOutOfServer } from "@/lib/session";
import { applyPushAccount, getPushAccount } from "@/lib/theme";
import { FAKE_PUSH_KEY, seed, store } from "../../../support/fake-transport";
import { installPushBrowser, removePushBrowser } from "../../../support/push-browser";

const OTHER_KEY =
  "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";

const mine = () => store.push.subscriptions.get(store.push.session);

beforeEach(() => {
  seed();
  localStorage.clear();
});

afterEach(removePushBrowser);

describe("resyncPush, after an unlock", () => {
  it("sends the subscription again for the new session, without asking", async () => {
    const browser = installPushBrowser({ permission: "granted" });
    const held = browser.hold(FAKE_PUSH_KEY);
    applyPushAccount("ACCT-1");
    await resyncPush("ACCT-1");
    expect(mine()?.endpoint).toBe(held.endpoint);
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
    expect(mine()?.endpoint).toBe(browser.held()?.endpoint);
    expect(browser.requestPermission).not.toHaveBeenCalled();
  });

  it.each([
    { why: "it was turned on for another account", account: "ACCT-2", permission: "granted" },
    { why: "permission was taken back", account: "ACCT-1", permission: "denied" },
  ] as const)("does nothing when $why", async ({ account, permission }) => {
    const browser = installPushBrowser({ permission });
    browser.hold(FAKE_PUSH_KEY);
    applyPushAccount(account);
    await resyncPush("ACCT-1");
    expect(mine()).toBeUndefined();
  });
});

describe("signing out", () => {
  it("removes the subscription and forgets it was on, so the next person starts off", async () => {
    const browser = installPushBrowser({ permission: "granted" });
    const held = browser.hold(FAKE_PUSH_KEY);
    store.push.subscriptions.set(store.push.session, {
      endpoint: held.endpoint,
      waiting: true,
      landed: true,
    });
    applyPushAccount("ACCT-1");
    await signOutOfServer();
    expect(mine()).toBeUndefined();
    expect(held.unsubscribe).toHaveBeenCalled();
    expect(getPushAccount()).toBeNull();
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
