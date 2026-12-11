/**
 * Settings, Notices: one switch, saved for this browser, and a pointer to
 * Notifications while this device has none.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoticesCard } from "@/components/account/NoticesCard";
import { NotificationsCard } from "@/components/account/NotificationsCard";
import { _resetNoticesForTests, noticesEnabled } from "@/lib/notices/store";
import { sessionStore } from "@/lib/session";
import { getNoticesEnabled } from "@/lib/theme";
import { FAKE_PUSH_KEY, SEED_ACCOUNT_ID, seed, store } from "../../../support/fake-transport";
import { installPushBrowser, removePushBrowser } from "../../../support/push-browser";
import { renderRouted } from "../../../support/router";

beforeEach(() => {
  localStorage.clear();
  _resetNoticesForTests();
});

afterEach(() => {
  localStorage.clear();
  removePushBrowser();
  sessionStore.signOut();
});

const setUp = () => screen.queryByRole("link", { name: "Set up notifications" });

describe("NoticesCard", () => {
  it("is on by default, and the switch turns notices off and on", () => {
    render(() => <NoticesCard />);
    const toggle = screen.getByRole("switch", { name: "Show notices" });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(getNoticesEnabled()).toBe(false);
    expect(noticesEnabled()).toBe(false);

    fireEvent.click(toggle);
    expect(getNoticesEnabled()).toBe(true);
  });

  it("says notices never carry anything from a note", () => {
    render(() => <NoticesCard />);
    expect(screen.getByText(/never anything from a note/)).toBeInTheDocument();
  });

  it.each([
    { here: "has no subscription", device: "off" as const },
    { here: "is subscribed", device: "on" as const },
    { here: "is on a server that sends none", device: "server-off" as const },
  ])("points at Notifications only while this device $here", async ({ device }) => {
    seed();
    sessionStore.signIn("bearer", SEED_ACCOUNT_ID);
    const browser = installPushBrowser({ permission: device === "on" ? "granted" : "default" });
    if (device === "on") {
      const held = browser.hold(FAKE_PUSH_KEY);
      store.push.subscriptions.set(store.push.session, {
        endpoint: held.endpoint,
        waiting: true,
        landed: true,
      });
    }
    if (device === "server-off") store.push.available = false;
    renderRouted(() => (
      <>
        <NoticesCard />
        <NotificationsCard />
      </>
    ));
    if (device !== "off") {
      await screen.findByText(device === "on" ? "On for this device" : /not set up on this server/);
      expect(setUp()).toBeNull();
      return;
    }
    const link = await screen.findByRole("link", { name: "Set up notifications" });
    expect(link.getAttribute("href")).toMatch(/#notifications$/);
    expect(document.getElementById("notifications")).toHaveTextContent(/Turn on for this device/);
    // Once turned on here, the pointer goes.
    fireEvent.click(screen.getByRole("button", { name: "Turn on for this device" }));
    await screen.findByText("On for this device");
    expect(setUp()).toBeNull();
  });
});
