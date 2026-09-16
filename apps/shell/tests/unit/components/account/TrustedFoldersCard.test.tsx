/**
 * Integration test: Settings → Trusted folders. A curated list of trusted
 * folders (with Untrust) plus an add control that offers the user's untrusted
 * folders (from note paths), persisting through the folder-settings API.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrustedFoldersCard } from "@/components/account/TrustedFoldersCard";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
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

describe("TrustedFoldersCard", () => {
  /**
   * Trust now has a prerequisite: a folder no agent can read cannot be
   * trusted, because auto-accept applies to proposals and none can arrive.
   * Tests that expect a folder to be trustable have to share it first.
   */
  async function share(...folders: string[]) {
    for (const f of folders) await transport.folders.settings.setAgentReadable(f, true);
  }

  it("offers the user's untrusted folders in the add control", async () => {
    await share("captures", "decisions", "projects");
    render(() => <TrustedFoldersCard />);
    // The seed notes live under captures/, decisions/, projects/ — all offered.
    await waitFor(() => expect(screen.getByTestId("trusted-folders-add")).toBeInTheDocument(), {
      timeout: 3000,
    });
    await withOpenSelect("trusted-folders-add", (list) => {
      for (const name of ["captures", "decisions", "projects"]) {
        expect(within(list).getByRole("option", { name })).toBeInTheDocument();
      }
    });
    // Nothing trusted yet → the empty-state copy is shown.
    expect(screen.getByText(/No trusted folders/i)).toBeInTheDocument();
  });

  it("does not offer a folder that agents cannot read", async () => {
    await share("captures");
    render(() => <TrustedFoldersCard />);
    await waitFor(() => expect(screen.getByTestId("trusted-folders-add")).toBeInTheDocument(), {
      timeout: 3000,
    });
    await withOpenSelect("trusted-folders-add", (list) => {
      expect(within(list).getByRole("option", { name: "captures" })).toBeInTheDocument();
      // Offering these would put a refusal behind the only control on the card.
      expect(within(list).queryByRole("option", { name: "decisions" })).not.toBeInTheDocument();
      expect(within(list).queryByRole("option", { name: "projects" })).not.toBeInTheDocument();
    });
  });

  it("adds a folder to the trusted list and persists it through the API", async () => {
    await share("captures");
    render(() => <TrustedFoldersCard />);
    await waitFor(() => expect(screen.getByTestId("trusted-folders-add")).toBeInTheDocument(), {
      timeout: 3000,
    });
    await chooseOption("trusted-folders-add", "captures");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    // It moves into the trusted list (with an Untrust action) and persists.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Untrust" })).toBeInTheDocument(),
    );
    expect(await transport.folders.settings.list()).toEqual([
      { folder_path: "captures", auto_accept: true, agent_readable: true, kind: "folder" },
    ]);
  });

  it("drops a trusted folder from the list when it is unshared", async () => {
    await share("captures");
    await transport.folders.settings.upsert("captures", true);
    await transport.folders.settings.setAgentReadable("captures", null);
    render(() => <TrustedFoldersCard />);
    await waitFor(() => expect(screen.getByText(/No trusted folders/i)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByRole("button", { name: "Untrust" })).not.toBeInTheDocument();
  });

  it("lists an already-trusted folder and untrusts it", async () => {
    await share("decisions");
    await transport.folders.settings.upsert("decisions", true);
    render(() => <TrustedFoldersCard />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.click(screen.getByRole("button", { name: "Untrust" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Untrust" })).toBeNull());
    expect(await transport.folders.settings.list()).toEqual([]);
  });
});

/**
 * Notes trusted one at a time.
 *
 * Trust is the review-queue bypass, so this card is the one place a user can
 * check what an agent may write without being asked. A note listed among the
 * folders would read as "everything under this path", which for a trusted path
 * is the difference between one note and a subtree of them.
 */
describe("TrustedFoldersCard with per-note rules", () => {
  it("lists a trusted note under its own heading and untrusts it", async () => {
    await transport.folders.settings.setAgentReadable("decisions/mock-layer", true, "file");
    await transport.folders.settings.upsert("decisions/mock-layer", true, "file");
    render(() => <TrustedFoldersCard />);

    await waitFor(
      () => expect(screen.getByText(/Single notes you have trusted/i)).toBeInTheDocument(),
      {
        timeout: 3000,
      },
    );
    expect(screen.getByText("decisions/mock-layer")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Untrust" }));
    await waitFor(async () => expect(await transport.folders.settings.list()).toEqual([]));
  });

  it("does not list a trusted note whose share has since been withdrawn", async () => {
    // Unsharing takes precedence everywhere else; the audit surface has to
    // agree, or it would claim a bypass that can never fire.
    await transport.folders.settings.setAgentReadable("decisions/mock-layer", true, "file");
    await transport.folders.settings.upsert("decisions/mock-layer", true, "file");
    await transport.folders.settings.setAgentReadable("decisions/mock-layer", null, "file");
    render(() => <TrustedFoldersCard />);

    await waitFor(() => expect(screen.getByText(/No trusted folders/i)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.queryByText(/Single notes you have trusted/i)).toBeNull();
  });
});
