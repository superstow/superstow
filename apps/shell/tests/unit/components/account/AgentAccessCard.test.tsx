/**
 * Settings → Agent access: the one place that answers "what can agents see,
 * and where do their changes land?" across every explicit setting.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentAccessCard } from "@/components/account/AgentAccessCard";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { chooseOption, selectedLabel } from "../../../support/select";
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
    expect(screen.getByText(/On a paid plan their changes land straight away/)).toBeInTheDocument();
  });

  it("lists every explicit setting, folders before notes, with its level", async () => {
    await transport.folders.settings.set("decisions", "trusted");
    await transport.folders.settings.set("captures", "shared");
    await transport.folders.settings.set("decisions/mock-layer", "private", "file");
    render(() => <AgentAccessCard />);
    const list = await waitFor(() => screen.getByTestId("agent-access-list"), { timeout: 3000 });

    const rows = within(list).getAllByRole("listitem");
    expect(rows.map((r) => r.querySelector("span")?.textContent)).toEqual([
      "captures",
      "decisions",
      "decisions/mock-layer (one note)",
    ]);
    expect(selectedLabel("agent-access-level-decisions")).toBe("Trusted");
    expect(selectedLabel("agent-access-level-decisions/mock-layer")).toBe("Private");
  });

  it("changes a level in place, keeping the rule", async () => {
    await transport.folders.settings.set("captures", "trusted");
    render(() => <AgentAccessCard />);
    await waitFor(
      () => expect(screen.getByTestId("agent-access-level-captures")).toBeInTheDocument(),
      {
        timeout: 3000,
      },
    );

    await chooseOption("agent-access-level-captures", "Shared");
    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        { folder_path: "captures", access: "shared", kind: "folder" },
      ]),
    );
  });

  it("Inherit drops the setting", async () => {
    await transport.folders.settings.set("captures", "shared");
    render(() => <AgentAccessCard />);
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.click(screen.getByRole("button", { name: "Inherit" }));
    await waitFor(async () => expect(await transport.folders.settings.list()).toEqual([]));
  });

  it("adds a folder at the chosen level", async () => {
    render(() => <AgentAccessCard />);
    await waitFor(() => expect(screen.getByTestId("agent-access-add")).toBeInTheDocument(), {
      timeout: 3000,
    });

    await chooseOption("agent-access-add", "decisions");
    await chooseOption("agent-access-add-level", "Trusted");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    await waitFor(async () =>
      expect(await transport.folders.settings.list()).toEqual([
        { folder_path: "decisions", access: "trusted", kind: "folder" },
      ]),
    );
  });
});
