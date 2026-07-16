/**
 * Integration test: render NoteReadView against the seeded mock, exercise
 * the four error paths the surface handles.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { install } from "@/lib/api/mock/install";
import { SEED_KDF_PARAMS, SEED_PASSPHRASE } from "@/lib/api/mock/seed";
import { deriveContentKey } from "@/lib/crypto";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { lockForTest, unlockForTest } from "../../../support/unlock";

// NoteReadView embeds NoteRightPane, which uses useNavigate — renders need a
// Router context.
function renderView(component: () => JSX.Element) {
  return render(() => (
    <MemoryRouter>
      <Route path="*" component={component} />
    </MemoryRouter>
  ));
}

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  lockForTest();
  await install();
  _resetNotesStoreForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
  lockForTest();
});

describe("NoteReadView", () => {
  it("decrypts and renders the seeded note body", async () => {
    unlockForTest(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("shows the Unreadable treatment when the content key is wrong", async () => {
    unlockForTest(new Uint8Array(32).fill(0xaa));
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(
      () => expect(screen.getByText(/Could not decrypt this note/)).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(screen.getByText(/code: crypto\./)).toBeInTheDocument();
  });

  it("shows the not-found state for an unknown note id", async () => {
    unlockForTest(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    renderView(() => <NoteReadView noteId="note-does-not-exist" />);
    await waitFor(() => expect(screen.getByText("Note not found.")).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("calls onUnauthorized when there's no content key in memory", async () => {
    lockForTest();
    const onUnauthorized = vi.fn();
    renderView(() => <NoteReadView noteId="note-001" onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled(), { timeout: 1000 });
  });

  it("shows the network-error state and Try again button on a server error", async () => {
    unlockForTest(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    (window as unknown as Record<string, unknown>).__mvMockFail = "server_error";
    renderView(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/Couldn't load this note/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByRole("button", { name: /Try again/ })).toBeInTheDocument();
  });
});
