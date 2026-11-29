/**
 * Settings -> Agent access: what the levels mean, and where to set them.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
});

describe("AgentAccessCard", () => {
  it("explains the three levels and where to set them", async () => {
    render(() => <AgentAccessCard />);
    expect(await screen.findByText(/Agents can't see it\./)).toBeInTheDocument();
    expect(screen.getByText(/Deletes still come to you\./)).toBeInTheDocument();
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

  it("does not list what has a level: the explorer shows that", async () => {
    await transport.folders.settings.set("captures", "shared");
    render(() => <AgentAccessCard />);
    await screen.findByText(/Agents can't see it\./);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("captures")).toBeNull();
  });
});
