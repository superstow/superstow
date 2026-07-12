/**
 * Integration test: Settings → Trusted folders. A curated list of trusted
 * folders (with Untrust) plus an add control that offers the user's untrusted
 * folders (from note paths), persisting through the folder-settings API.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrustedFoldersCard } from "@/components/account/TrustedFoldersCard";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  await install();
  _resetNotesStoreForTests();
  enableNotesOnClient();
  refetchNotes();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
});

describe("TrustedFoldersCard", () => {
  it("offers the user's untrusted folders in the add control", async () => {
    render(() => <TrustedFoldersCard />);
    // The seed notes live under captures/, decisions/, projects/ — all offered.
    await waitFor(
      () => expect(screen.getByRole("option", { name: "captures" })).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(screen.getByRole("option", { name: "decisions" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "projects" })).toBeInTheDocument();
    // Nothing trusted yet → the empty-state copy is shown.
    expect(screen.getByText(/No trusted folders/i)).toBeInTheDocument();
  });

  it("adds a folder to the trusted list and persists it through the API", async () => {
    render(() => <TrustedFoldersCard />);
    const select = await waitFor(() => screen.getByRole("combobox", { name: /folder to trust/i }), {
      timeout: 3000,
    });
    fireEvent.change(select, { target: { value: "captures" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));

    // It moves into the trusted list (with an Untrust action) and persists.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Untrust" })).toBeInTheDocument(),
    );
    expect(await api.folders.settings.list()).toEqual([
      { folder_path: "captures", auto_accept: true },
    ]);
  });

  it("lists an already-trusted folder and untrusts it", async () => {
    await api.folders.settings.upsert("decisions", true);
    render(() => <TrustedFoldersCard />);
    await waitFor(() => expect(screen.getByText("decisions")).toBeInTheDocument(), {
      timeout: 3000,
    });

    fireEvent.click(screen.getByRole("button", { name: "Untrust" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Untrust" })).toBeNull());
    expect(await api.folders.settings.list()).toEqual([]);
  });
});
