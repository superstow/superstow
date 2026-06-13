/**
 * Integration test: Settings → Trusted folders. Offers the user's real
 * folders (from note paths) to opt into auto-accept, persisting through the
 * folder-settings API.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrustedFoldersCard } from "@/components/account/TrustedFoldersCard";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { clearBearer } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  await install();
  _resetNotesStoreForTests();
  enableNotesOnClient();
  refetchNotes();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
});

describe("TrustedFoldersCard", () => {
  it("lists the user's folders derived from note paths", async () => {
    render(() => <TrustedFoldersCard />);
    // The seed notes live under captures/, decisions/, projects/.
    await waitFor(() => expect(screen.getByText("captures")).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByText("decisions")).toBeInTheDocument();
    expect(screen.getByText("projects")).toBeInTheDocument();
  });

  it("trusts a folder and persists it through the API", async () => {
    render(() => <TrustedFoldersCard />);
    const toggle = await waitFor(
      () => screen.getByRole("switch", { name: /trust folder captures/i }),
      { timeout: 3000 },
    );
    expect(toggle).toHaveAttribute("aria-checked", "false");

    fireEvent.click(toggle);

    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    const settings = await api.folders.settings.list();
    expect(settings).toEqual([{ folder_path: "captures", auto_accept: true }]);
  });

  it("reflects an already-trusted folder as on, and untrusts it", async () => {
    await api.folders.settings.upsert("decisions", true);
    render(() => <TrustedFoldersCard />);
    const toggle = await waitFor(
      () => screen.getByRole("switch", { name: /trust folder decisions/i }),
      { timeout: 3000 },
    );
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));

    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "false"));
    expect(await api.folders.settings.list()).toEqual([]);
  });
});
