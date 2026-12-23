/**
 * Settings, Notifications, in the app: one switch, saved for this browser, and
 * a pointer to the device part of the card while this device has none.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsCard } from "@/components/account/NotificationsCard";
import { _resetNoticesForTests, noticesEnabled, setNoticesEnabled } from "@/lib/notices/store";
import { sessionStore } from "@/lib/session";
import { getNoticesEnabled } from "@/lib/theme";
import { FAKE_PUSH_KEY, SEED_ACCOUNT_ID, seed, store } from "../../../support/fake-transport";
import { installPushBrowser, removePushBrowser } from "../../../support/push-browser";
import { renderRouted } from "../../../support/router";

beforeEach(() => {
  seed();
  localStorage.clear();
  _resetNoticesForTests();
  sessionStore.signIn("bearer", SEED_ACCOUNT_ID);
});

afterEach(() => {
  localStorage.clear();
  removePushBrowser();
  sessionStore.signOut();
});

const setUp = () => screen.queryByText(/Turn them on below/);
const turnOn = () => screen.findByRole("button", { name: "Turn on for this device" });

describe("Notifications in the app", () => {
  it("are in one card with the device's own, under their own headings", () => {
    render(() => <NotificationsCard />);
    const card = screen.getByTestId("notifications-card");
    expect(card).toHaveTextContent(/^Notifications/);
    expect(screen.getByRole("region", { name: "In the app" })).toBeInTheDocument();
    expect(
      screen.getByRole("region", { name: "On this device, even with Superstow closed" }),
    ).toBeInTheDocument();
  });

  it("is on by default, and the switch turns them off and on", () => {
    render(() => <NotificationsCard />);
    const toggle = screen.getByRole("switch", { name: "Show notifications in the app" });
    expect(toggle).toHaveAttribute("aria-checked", "true");

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(getNoticesEnabled()).toBe(false);
    expect(noticesEnabled()).toBe(false);

    fireEvent.click(toggle);
    expect(getNoticesEnabled()).toBe(true);
  });

  it("says notifications never carry anything from a note", () => {
    render(() => <NotificationsCard />);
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
  ])("points at the device part only where this device $here", async ({
    setup,
    settled,
    shows,
  }) => {
    setup();
    renderRouted(NotificationsCard);
    await settled();
    // Let the status read land before judging the hidden rows.
    await waitFor(() => expect(Boolean(setUp())).toBe(shows));
  });

  it("drops the pointer once notifications are turned on here", async () => {
    installPushBrowser();
    renderRouted(NotificationsCard);
    expect(await screen.findByText(/Turn them on below/)).toBeInTheDocument();
    fireEvent.click(await turnOn());
    await screen.findByText("On for this device");
    expect(setUp()).toBeNull();
  });
});
