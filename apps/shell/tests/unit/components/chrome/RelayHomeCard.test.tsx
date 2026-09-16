/**
 * The relay is the thing remstow sells, and it was only ever visible inside
 * Settings: a new user could open the app and never learn the main thing it
 * does. These pin the two states the card has to get right, and the freshness
 * line, which is not decoration -- the relay is a mirror served as of the last
 * push, so a card implying "live" would misstate the posture the design rests
 * on.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RelayHomeCard } from "@/components/chrome/RelayHomeCard";
import { sessionStore } from "@/lib/session";
import { install, store } from "../../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../../support/unlock";

function renderCard() {
  return render(() => (
    <MemoryRouter>
      <Route path="*" component={() => <RelayHomeCard />} />
    </MemoryRouter>
  ));
}

beforeEach(async () => {
  sessionStore.signOut();
  install();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

describe("RelayHomeCard", () => {
  it("sells the relay when it is not set up, without pretending it is on", async () => {
    store.relay = null;
    renderCard();
    await waitFor(() =>
      expect(screen.getByText(/Reach your vault when this computer is off/i)).toBeInTheDocument(),
    );
    // The honest framing: nothing is shared by default.
    expect(screen.getByText(/nothing is shared by default/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Set up the relay/i })).toBeInTheDocument();
  });

  it("reports what is shared and how fresh it is once enabled", async () => {
    store.relay = {
      url: "https://relay.test",
      pairing_id: "pair-relay",
      bearer: "b",
      provisioned_at: "2026-09-01T00:00:00Z",
      last_push_at: "2026-09-10T02:00:00Z",
      last_pull_at: null,
    };
    store.folderSettings.set("captures", {
      folder_path: "captures",
      auto_accept: false,
      agent_readable: true,
      kind: "folder",
    });
    renderCard();

    await waitFor(() =>
      expect(screen.getByTestId("relay-home-summary")).toHaveTextContent(/Sharing 1 folder/i),
    );
    // As-of, not "live": the relay is a mirror.
    expect(screen.getByTestId("relay-home-freshness")).toHaveTextContent(/as of/i);
  });

  it("says plainly when the relay is on but holds nothing", async () => {
    store.relay = {
      url: "https://relay.test",
      pairing_id: "pair-relay",
      bearer: "b",
      provisioned_at: "2026-09-01T00:00:00Z",
      last_push_at: null,
      last_pull_at: null,
    };
    for (const key of [...store.folderSettings.keys()]) store.folderSettings.delete(key);
    renderCard();

    await waitFor(() =>
      expect(screen.getByTestId("relay-home-summary")).toHaveTextContent(/Nothing is shared yet/i),
    );
    // An enabled relay that was never pushed to holds nothing, and says so
    // rather than showing a reassuring blank.
    expect(screen.getByTestId("relay-home-freshness")).toHaveTextContent(/Not pushed yet/i);
  });
});
