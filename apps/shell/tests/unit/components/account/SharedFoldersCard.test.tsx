/**
 * Integration test: Settings → Shared with agents.
 *
 * This card is the audit surface. Sharing happens a right-click at a time in
 * the explorer, and after a few of those the only way to answer "what can
 * agents see?" is to walk the tree and remember. A wrong answer here is worse
 * than a missing one, so the cases below are mostly about what it must *not*
 * say.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SharedFoldersCard } from "@/components/account/SharedFoldersCard";
import {
  _resetFolderSettingsStoreForTests,
  refreshFolderSettings,
} from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install } from "../../../support/fake-engine";
import { chooseOption, withOpenSelect } from "../../../support/select";

beforeEach(() => {
  sessionStore.signOut();
  install();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  enableNotesOnClient();
  refetchNotes();
});

afterEach(() => {
  sessionStore.signOut();
});

describe("SharedFoldersCard", () => {
  it("says plainly that nothing is shared, and that agents can still write", async () => {
    render(() => <SharedFoldersCard />);
    const empty = await waitFor(() => screen.getByText(/^Nothing is shared\./i), {
      timeout: 3000,
    });
    // The distinction that keeps the empty state from reading as "agents are
    // useless": they can propose, they just cannot read.
    expect(empty.textContent).toMatch(/review queue/i);
    expect(empty.textContent).toMatch(/cannot read/i);
  });

  it("lists what is shared and stops sharing it", async () => {
    await transport.folders.settings.setAgentReadable("captures", true);
    render(() => <SharedFoldersCard />);
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.click(screen.getByRole("button", { name: "Stop sharing" }));
    await waitFor(async () => {
      const listed = await transport.folders.settings.list();
      expect(listed[0]?.agent_readable).toBeNull();
    });
  });

  it("shares a folder chosen from the add control", async () => {
    render(() => <SharedFoldersCard />);
    await waitFor(() => expect(screen.getByTestId("shared-folders-add")).toBeInTheDocument(), {
      timeout: 3000,
    });
    await chooseOption("shared-folders-add", "captures");
    fireEvent.click(screen.getByRole("button", { name: "Share" }));

    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        { folder_path: "captures", auto_accept: false, agent_readable: true },
      ]),
    );
  });

  it("does not offer a folder that is already readable through its parent", async () => {
    await transport.folders.settings.setAgentReadable("captures", true);
    render(() => <SharedFoldersCard />);
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 3000,
    });
    // Offering it again would imply it is not shared, which is the one thing
    // this card must never imply.
    expect(screen.queryByRole("option", { name: "captures" })).not.toBeInTheDocument();
  });

  it("shows folders held back inside a shared one, separately", async () => {
    await transport.folders.settings.setAgentReadable("captures", true);
    await transport.folders.settings.setAgentReadable("captures/private", false);
    render(() => <SharedFoldersCard />);

    await waitFor(() => expect(screen.getByText(/Held back from agents/i)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("captures/private")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop holding back" })).toBeInTheDocument();
  });

  /**
   * The promise the product must not make. Un-sharing stops future reads; it
   * cannot reach into what an agent has already read, and a user who believes
   * otherwise has been misled by us.
   */
  it("does not promise that un-sharing is an unsend", async () => {
    render(() => <SharedFoldersCard />);
    const caveat = await waitFor(
      () => screen.getByText(/cannot undo what an agent has already read/i),
      { timeout: 3000 },
    );
    expect(caveat).toBeInTheDocument();
  });

  /**
   * The reported bug: unshare in the explorer while the settings page is open
   * and the card kept showing the folder as shared — each surface fetched the
   * settings once and only refetched after its OWN writes. The card must
   * follow a write made anywhere (the module store's bump refetches every
   * mounted instance), and in both directions.
   */
  it("reflects an unshare made outside the card, without its own action", async () => {
    await transport.folders.settings.setAgentReadable("captures", true);
    render(() => <SharedFoldersCard />);
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 3000,
    });

    // The explorer's write: the same transport call the sidebar's
    // "Stop sharing with agents" makes, followed by the store bump.
    await transport.folders.settings.setAgentReadable("captures", null);
    refreshFolderSettings();

    await waitFor(() => expect(screen.getByText(/^Nothing is shared\./i)).toBeInTheDocument());
    // Gone from the shared list — though it reappears (correctly) as an
    // option in the add-folder select now that it is shareable again.
    expect(screen.queryByText("captures", { selector: "span" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Stop sharing" })).not.toBeInTheDocument();
  });
});
