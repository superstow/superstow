/**
 * Settings -> Agent access: what the levels mean, and where to set them.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentAccessCard } from "@/components/account/AgentAccessCard";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  await unlockForTest();
  enableNotesOnClient();
  refetchNotes();
});

afterEach(() => {
  sessionStore.signOut();
  vi.restoreAllMocks();
});

describe("AgentAccessCard", () => {
  it("explains the three levels and where to set them", async () => {
    render(() => <AgentAccessCard />);
    expect(await screen.findByText(/Agents can't see it\./)).toBeInTheDocument();
    expect(screen.getByText(/Agents can't delete notes\./)).toBeInTheDocument();
    expect(screen.getByText(/their changes land straight away/)).toBeInTheDocument();
    expect(screen.getByText(/right-click a folder or note in the explorer/)).toBeInTheDocument();
  });

  it("says agents propose changes, not suggest them", async () => {
    render(() => <AgentAccessCard />);
    expect(await screen.findByText(/Agents read it and propose changes/)).toBeInTheDocument();
    expect(screen.queryByText(/suggest/i)).toBeNull();
  });

  it("allows proposals at the root until the person blocks them", async () => {
    render(() => <AgentAccessCard />);
    const group = await screen.findByRole("radiogroup", { name: "Root proposals" });
    const allow = await screen.findByRole("radio", { name: "Allow" });
    await waitFor(() => expect(allow).toBeChecked());
    expect(group).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Block" }));
    await waitFor(async () =>
      expect(await transport.folders.settings.rootProposals()).toBe("block"),
    );
    expect(screen.getByRole("radio", { name: "Block" })).toBeChecked();
  });

  it("shows the setting as stored", async () => {
    await transport.folders.settings.setRootProposals("block");
    render(() => <AgentAccessCard />);
    const block = await screen.findByRole("radio", { name: "Block" });
    await waitFor(() => expect(block).toBeChecked());
  });

  it("keeps the new choice shown while the stored one is read again", async () => {
    render(() => <AgentAccessCard />);
    const allow = await screen.findByRole("radio", { name: "Allow" });
    await waitFor(() => expect(allow).toBeChecked());

    // The read after the save is slow to answer.
    let answer: (v: "block") => void = () => {};
    vi.spyOn(transport.folders.settings, "rootProposals").mockImplementation(
      () => new Promise((resolve) => (answer = resolve)),
    );
    const saved = vi.spyOn(transport.folders.settings, "setRootProposals");
    fireEvent.click(screen.getByRole("radio", { name: "Block" }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    await saved.mock.results[0]?.value;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByRole("radio", { name: "Block" })).toBeChecked();
    expect(allow).not.toBeChecked();
    answer("block");
    await waitFor(() => expect(screen.getByRole("radio", { name: "Block" })).toBeChecked());
  });

  it("shows neither choice, and says so, when the setting cannot be read", async () => {
    vi.spyOn(transport.folders.settings, "rootProposals").mockRejectedValue(
      new Error("the rules document's root proposals setting is malformed"),
    );
    render(() => <AgentAccessCard />);
    expect(await screen.findByText(/could not read this setting/i)).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Allow" })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Block" })).not.toBeChecked();
  });

  it("describes the control by what it covers: outside the folders shared with agents", async () => {
    render(() => <AgentAccessCard />);
    const group = await screen.findByRole("radiogroup", { name: "Root proposals" });
    expect(group).toHaveAccessibleDescription(/outside the folders you share with them/);
    expect(screen.queryByText(/no level set/)).toBeNull();
  });

  it("starts new notes private until the person picks a default level", async () => {
    render(() => <AgentAccessCard />);
    const group = await screen.findByRole("radiogroup", { name: "Default level for new notes" });
    const priv = screen.getByRole("radio", { name: "Private" });
    await waitFor(() => expect(priv).toBeChecked());
    expect(group).toHaveAccessibleDescription(/only what you make from now on/);

    fireEvent.click(screen.getByRole("radio", { name: "Shared" }));
    await waitFor(async () =>
      expect(await transport.folders.settings.defaultAccess()).toBe("shared"),
    );
    expect(screen.getByRole("radio", { name: "Shared" })).toBeChecked();
  });

  it("says accepted root proposals take the default level, not that they stay private", async () => {
    render(() => <AgentAccessCard />);
    const group = await screen.findByRole("radiogroup", { name: "Root proposals" });
    expect(group).toHaveAccessibleDescription(/default level for new notes/);
    expect(group).not.toHaveAccessibleDescription(/stay private/);
  });

  it("does not list what has a level: the explorer shows that", async () => {
    await transport.folders.settings.set("captures", "shared");
    render(() => <AgentAccessCard />);
    await screen.findByText(/Agents can't see it\./);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("captures")).toBeNull();
  });
});
