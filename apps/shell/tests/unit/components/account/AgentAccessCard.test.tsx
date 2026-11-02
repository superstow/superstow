/**
 * Settings -> Agent access: what the levels mean, and where to set them.
 */

import { render, screen } from "@solidjs/testing-library";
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

  it("does not list what has a level: the explorer shows that", async () => {
    await transport.folders.settings.set("captures", "shared");
    render(() => <AgentAccessCard />);
    await screen.findByText(/Agents can't see it\./);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("captures")).toBeNull();
  });
});
