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
    kind: "folder",
  });
}

const CREDENTIAL = `${SEED_ACCOUNT_ID}.provision-secret`;

/** An enabled connection, as relay.json holds it, with sensible defaults. */
function connected(overrides: Partial<NonNullable<typeof store.relay>> = {}): void {
  store.relay = {
    url: "https://relay.example.com",
    pairing_id: "pair_00000042",
    bearer: "pair_00000042.SECRETBASE32",
    provisioned_at: new Date().toISOString(),
    last_push_at: null,
    last_pull_at: null,
    ...overrides,
  };
}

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
    connected();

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
    connected();

    render(() => <RelayCard />);
    await userEvent.click(await screen.findByRole("button", { name: /push now/i }));

    expect(await screen.findByText(/pushed/i)).toBeInTheDocument();
    expect(store.relay?.last_push_at).not.toBeNull();
  });

  /// Pull with an empty queue says so plainly -- "nothing waiting" is the
  /// normal case and must not read like a failure.
  it("pulls and says the queue is current when nothing is waiting", async () => {
    connected();

    render(() => <RelayCard />);
    await userEvent.click(await screen.findByRole("button", { name: /pull now/i }));

    expect(await screen.findByText(/nothing waiting/i)).toBeInTheDocument();
    expect(store.relay?.last_pull_at).not.toBeNull();
  });

  /// Turning the relay off must clear the card back to the enable form --
  /// and the connection record with it, because a card that says "disabled"
  /// above a still-configured bearer would be lying about what is held.
  it("disables and returns to the enable form", async () => {
    connected();

    render(() => <RelayCard />);
    await userEvent.click(await screen.findByRole("button", { name: /disable the relay/i }));

    expect(await screen.findByLabelText(/relay url/i)).toBeInTheDocument();
    expect(store.relay).toBeNull();
    // The fake relay answers, so the card can say the copy was deleted.
    expect(
      await screen.findByText(/copy of your shared folders has been deleted/i),
    ).toBeInTheDocument();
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

  /// The connector details are the product: the two urls and the bearer sit
  /// on the card with copy actions, the token masked until shown, so nobody
  /// has to open a connection file to point an agent at the relay.
  it("shows the connector urls and the masked bearer with copy actions", async () => {
    connected();
    shareJournal();
    render(() => <RelayCard />);

    await waitFor(() => expect(screen.getByText(/connect an agent/i)).toBeInTheDocument());
    expect(screen.getByText(/supports oauth and a pairing bearer/i)).toBeInTheDocument();
    expect(screen.getByText(/depending on your client, choose one/i)).toBeInTheDocument();
    expect(screen.queryByText(/claude|chatgpt|grok|mistral/i)).not.toBeInTheDocument();
    expect(screen.getByDisplayValue("https://relay.example.com/mcp")).toBeInTheDocument();
    expect(screen.getByDisplayValue("https://relay.example.com/bearer/mcp")).toBeInTheDocument();
    const token = screen.getByDisplayValue("pair_00000042.SECRETBASE32") as HTMLInputElement;
    expect(token.type).toBe("password");

    await userEvent.click(screen.getByRole("button", { name: /show/i }));
    const revealed = screen.getByDisplayValue("pair_00000042.SECRETBASE32") as HTMLInputElement;
    expect(revealed.type).toBe("text");

    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (t: string) => written.push(t) },
      configurable: true,
    });
    const copyButtons = screen.getAllByRole("button", { name: /copy/i });
    expect(copyButtons.length).toBeGreaterThan(0);
    await userEvent.click(copyButtons[0] as HTMLElement);
    expect(written).toContain("https://relay.example.com/mcp");
  });

  /// A hosted relay's OAuth door is on mcp.; the pairing-bearer door is the
  /// sibling bearer. host so OAuth discovery is not visible on the same origin.
  it("points the bearer door at the sibling hostname when the relay is on mcp.", async () => {
    connected({ url: "https://mcp.remstow.com" });
    render(() => <RelayCard />);

    await waitFor(() =>
      expect(screen.getByDisplayValue("https://mcp.remstow.com/mcp")).toBeInTheDocument(),
    );
    expect(screen.getByDisplayValue("https://bearer.remstow.com/bearer/mcp")).toBeInTheDocument();
  });
});
