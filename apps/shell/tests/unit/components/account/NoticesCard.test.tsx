/**
 * Settings, Notices: one switch, saved for this browser, and a pointer to
 * Notifications while this device has none.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoticesCard } from "@/components/account/NoticesCard";
import { NotificationsCard } from "@/components/account/NotificationsCard";
import { _resetNoticesForTests, noticesEnabled, setNoticesEnabled } from "@/lib/notices/store";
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
const turnOn = () => screen.findByRole("button", { name: "Turn on for this device" });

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
    {
      here: "can turn them on but has not",
      setup: () => installPushBrowser(),
      settled: () => turnOn(),
      shows: true,
    },
    {
      here: "is an iPhone in Safari, which can once added to the Home Screen",
      setup: () => vi.stubGlobal("navigator", { ...navigator, userAgent: "iPhone OS 17_4" }),
      settled: () => screen.findByText(/work only in Superstow added to your Home Screen/),
      shows: true,
    },
    {
      here: "is subscribed",
      setup: () => {
        const held = installPushBrowser({ permission: "granted" }).hold(FAKE_PUSH_KEY);
        store.push.subscriptions.set(store.push.session, {
          endpoint: held.endpoint,
          waiting: true,
          landed: true,
        });
      },
      settled: () => screen.findByText("On for this device"),
      shows: false,
    },
    {
      here: "is a browser that cannot show notifications",
      setup: () => undefined,
      settled: () => screen.findByText(/cannot show notifications/),
      shows: false,
    },
    {
      here: "is on a server that sends none",
      setup: () => {
        installPushBrowser();
        store.push.available = false;
      },
      settled: () => screen.findByText(/not set up on this server/),
      shows: false,
    },
    {
      here: "has notices switched off",
      setup: () => {
        installPushBrowser();
        setNoticesEnabled(false);
      },
      settled: () => turnOn(),
      shows: false,
    },
  ])("points at Notifications only where this device $here", async ({ setup, settled, shows }) => {
    seed();
    sessionStore.signIn("bearer", SEED_ACCOUNT_ID);
    setup();
    renderRouted(() => (
      <>
        <NoticesCard />
        <NotificationsCard />
      </>
    ));
    await settled();
    // Let the status read land before judging the hidden rows.
    await waitFor(() => expect(Boolean(setUp())).toBe(shows));
    if (!shows) return;
    expect(setUp()?.getAttribute("href")).toMatch(/#notifications$/);
  });

  it("drops the pointer once notifications are turned on here", async () => {
    seed();
    sessionStore.signIn("bearer", SEED_ACCOUNT_ID);
    installPushBrowser();
    renderRouted(() => (
      <>
        <NoticesCard />
        <NotificationsCard />
      </>
    ));
    expect(await screen.findByRole("link", { name: "Set up notifications" })).toBeInTheDocument();
    fireEvent.click(await turnOn());
    await screen.findByText("On for this device");
    expect(setUp()).toBeNull();
  });
});
