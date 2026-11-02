/**
 * Settings → Agent access: the one place that answers "what can agents see,
 * and where do their changes land?" across every explicit setting.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentAccessCard } from "@/components/account/AgentAccessCard";
import { type WorkspaceUi, WorkspaceUiProvider } from "@/components/chrome/workspace-ui";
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
  it("explains the three levels and says plainly that nothing is shared", async () => {
    render(() => <AgentAccessCard />);
    const empty = await waitFor(() => screen.getByTestId("agent-access-empty"), {
      timeout: 3000,
    });
    expect(empty.textContent).toMatch(/review queue/i);
    expect(screen.getByText(/Agents can't see it\./)).toBeInTheDocument();
    expect(screen.getByText(/Deletes still come to you\./)).toBeInTheDocument();
    expect(screen.getByText(/their changes land straight away/)).toBeInTheDocument();
  });

  it("lists every explicit setting, folders before notes, with its level", async () => {
    await transport.folders.settings.set("decisions", "trusted");
    await transport.folders.settings.set("captures", "shared");
    await transport.folders.settings.set("decisions/mock-layer", "private", "file");
    render(() => <AgentAccessCard />);
    const list = await waitFor(() => screen.getByTestId("agent-access-list"), { timeout: 3000 });

    await waitFor(() =>
      expect(
        within(list)
          .getAllByRole("listitem")
          .map((r) => r.textContent),
      ).toEqual(["capturesShared", "decisionsTrusted", "decisions/mock-layer(one note)Private"]),
    );
  });

  it("has nothing to set a level with: that happens in the explorer", async () => {
    await transport.folders.settings.set("captures", "shared");
    render(() => <AgentAccessCard />);
    await screen.findByRole("button", { name: /Show captures in the explorer/ });

    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Inherit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add" })).toBeNull();
    expect(screen.getByText(/find it in the explorer and right-click it/)).toBeInTheDocument();
  });

  it("a row opens the explorer and reveals its item", async () => {
    await transport.folders.settings.set("decisions/mock-layer", "private", "file");
    const toggleSidebar = vi.fn();
    const reveal = vi.fn();
    const ui = {
      collapsed: () => true,
      toggleSidebar,
      explorerActions: () => ({ reveal }),
    } as unknown as WorkspaceUi;
    render(() => (
      <WorkspaceUiProvider value={ui}>
        <AgentAccessCard />
      </WorkspaceUiProvider>
    ));

    fireEvent.click(await screen.findByRole("button", { name: /Show decisions\/mock-layer/ }));

    expect(toggleSidebar).toHaveBeenCalledOnce();
    expect(reveal).toHaveBeenCalledWith("decisions/mock-layer", "file");
  });

  it("a rule whose folder has gone says so, and can be removed", async () => {
    await transport.folders.settings.set("moved-away", "shared");
    await transport.folders.settings.set("captures", "shared");
    render(() => <AgentAccessCard />);

    const gone = await screen.findByTestId("agent-access-row-moved-away");
    await within(gone).findByText("Covers nothing");
    expect(screen.queryByRole("button", { name: /Remove the level on captures/ })).toBeNull();

    fireEvent.click(within(gone).getByRole("button", { name: /Remove the level on moved-away/ }));
    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        { folder_path: "captures", access: "shared", kind: "folder" },
      ]),
    );
  });

  it("a level on an empty declared folder is not called dead", async () => {
    await transport.folders.dirs.create("empty-folder");
    await transport.folders.settings.set("empty-folder", "shared");
    render(() => <AgentAccessCard />);

    await screen.findByRole("button", { name: /Show empty-folder in the explorer/ });
    // Past the point where both lists have loaded.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("Covers nothing")).toBeNull();
  });
});
