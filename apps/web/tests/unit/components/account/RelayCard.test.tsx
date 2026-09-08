import { render, screen, waitFor } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RelayCard } from "@/components/account/RelayCard";
import { install } from "../../../support/fake-engine";
import { SEED_ACCOUNT_ID } from "../../../support/fake-engine/seed";
import { store } from "../../../support/fake-engine/store";
import { lockForTest, unlockForTest } from "../../../support/unlock";

/**
 * Integration test: Settings → Always-on relay.
 *
 * The card runs against the fake engine's real dispatch, so the wire shapes
 * it exercises are the ones the Rust command layer serves. The relay being
 * off must look off; enabling must say what connected; and what agents can
 * see -- the card's central promise -- must be the shared list itself.
 */

/** Share one folder so the connected card has something to name. */
function shareJournal(): void {
  store.folderSettings.set("journal", {
    folder_path: "journal",
    auto_accept: false,
    agent_readable: true,
  });
}

const CREDENTIAL = `${SEED_ACCOUNT_ID}.provision-secret`;

describe("RelayCard", () => {
  beforeEach(async () => {
    install();
    await unlockForTest();
  });

  afterEach(() => {
    lockForTest();
  });

  /// An off relay must look off, not like a form with an error in it.
  it("shows the enable form when no relay is configured", async () => {
    render(() => <RelayCard />);

    await waitFor(() => expect(screen.getByLabelText(/relay url/i)).toBeInTheDocument());
    expect(screen.getByLabelText(/provision credential/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /enable the relay/i })).toBeInTheDocument();
  });

  /// Enabling registers the pairing and the card says so, with the URL it
  /// actually connected to -- and the pairing shows up in the pairing list,
  /// because the push link is a pairing and must be revocable like one.
  it("enables with the URL and credential, then shows the connection", async () => {
    render(() => <RelayCard />);
    await userEvent.type(screen.getByLabelText(/relay url/i), "https://relay.example.com");
    await userEvent.type(screen.getByLabelText(/provision credential/i), CREDENTIAL);
    await userEvent.click(screen.getByRole("button", { name: /enable the relay/i }));

    expect(await screen.findByText(/https:\/\/relay.example.com/i)).toBeInTheDocument();
    expect(screen.getByText(/pair_/)).toBeInTheDocument();
    expect(screen.getByText(/registered with the relay/i)).toBeInTheDocument();
    expect(store.relay?.url).toBe("https://relay.example.com");
    expect(store.pairings.has(store.relay?.pairing_id ?? "")).toBe(true);
  });

  /// What agents can see is the promise, so the shared list is shown while
  /// connected -- and its absence says nothing is shared yet rather than
  /// leaving an empty list to imply the relay is doing nothing.
  it("lists the shared folders, and says when nothing is shared", async () => {
    shareJournal();
    store.relay = {
      url: "https://relay.example.com",
      pairing_id: "pair_00000042",
      provisioned_at: new Date().toISOString(),
      last_push_at: null,
      last_pull_at: null,
    };

    const { unmount } = render(() => <RelayCard />);
    expect(await screen.findByText("journal")).toBeInTheDocument();
    unmount();

    store.folderSettings.clear();
    render(() => <RelayCard />);
    expect(await screen.findByText(/nothing is shared yet/i)).toBeInTheDocument();
  });

  /// Push is the moment bytes leave; the result names what went and when.
  it("pushes on demand and reports the outcome", async () => {
    shareJournal();
    store.relay = {
      url: "https://relay.example.com",
      pairing_id: "pair_00000042",
      provisioned_at: new Date().toISOString(),
      last_push_at: null,
      last_pull_at: null,
    };

    render(() => <RelayCard />);
    await userEvent.click(await screen.findByRole("button", { name: /push now/i }));

    expect(await screen.findByText(/pushed/i)).toBeInTheDocument();
    expect(store.relay?.last_push_at).not.toBeNull();
  });

  /// Pull with an empty queue says so plainly -- "nothing waiting" is the
  /// normal case and must not read like a failure.
  it("pulls and says the queue is current when nothing is waiting", async () => {
    store.relay = {
      url: "https://relay.example.com",
      pairing_id: "pair_00000042",
      provisioned_at: new Date().toISOString(),
      last_push_at: null,
      last_pull_at: null,
    };

    render(() => <RelayCard />);
    await userEvent.click(await screen.findByRole("button", { name: /pull now/i }));

    expect(await screen.findByText(/nothing waiting/i)).toBeInTheDocument();
    expect(store.relay?.last_pull_at).not.toBeNull();
  });

  /// Turning the relay off must clear the card back to the enable form --
  /// and the connection record with it, because a card that says "disabled"
  /// above a still-configured bearer would be lying about what is held.
  it("disables and returns to the enable form", async () => {
    store.relay = {
      url: "https://relay.example.com",
      pairing_id: "pair_00000042",
      provisioned_at: new Date().toISOString(),
      last_push_at: null,
      last_pull_at: null,
    };

    render(() => <RelayCard />);
    await userEvent.click(await screen.findByRole("button", { name: /disable the relay/i }));

    expect(await screen.findByLabelText(/relay url/i)).toBeInTheDocument();
    expect(store.relay).toBeNull();
  });

  /// A credential naming another vault is the expected refusal: the message
  /// must say so, and the form must keep the user's typing.
  it("keeps the form and shows the reason when the credential is refused", async () => {
    render(() => <RelayCard />);
    await userEvent.type(screen.getByLabelText(/relay url/i), "https://relay.example.com");
    const credential = screen.getByLabelText(/provision credential/i);
    await userEvent.type(credential, "ACRN-OTHER-VAULT.wrong");
    await userEvent.click(screen.getByRole("button", { name: /enable the relay/i }));

    expect(await screen.findByText(/belongs to a different vault/i)).toBeInTheDocument();
    expect(credential).toHaveValue("ACRN-OTHER-VAULT.wrong");
    expect(store.relay).toBeNull();
  });
});
