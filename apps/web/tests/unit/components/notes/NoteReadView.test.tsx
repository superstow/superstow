/**
 * Integration test: render NoteReadView against the seeded mock, exercise
 * the four error paths the surface handles.
 */

import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteReadView } from "@/components/notes/NoteReadView";
import { install } from "@/lib/api/mock/install";
import { SEED_KDF_PARAMS, SEED_PASSPHRASE } from "@/lib/api/mock/seed";
import { clearContentKey, deriveContentKey, setContentKey } from "@/lib/crypto";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { clearBearer } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  clearContentKey();
  await install();
  _resetNotesStoreForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
  clearContentKey();
});

describe("NoteReadView", () => {
  it("decrypts and renders the seeded note body", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/First capture body/)).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("shows the Unreadable treatment when the content key is wrong", async () => {
    setContentKey(new Uint8Array(32).fill(0xaa));
    render(() => <NoteReadView noteId="note-001" />);
    await waitFor(
      () => expect(screen.getByText(/Could not decrypt this note/)).toBeInTheDocument(),
      { timeout: 3000 },
    );
    expect(screen.getByText(/code: crypto\./)).toBeInTheDocument();
  });

  it("shows the not-found state for an unknown note id", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => <NoteReadView noteId="note-does-not-exist" />);
    await waitFor(() => expect(screen.getByText("Note not found.")).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("calls onUnauthorized when there's no content key in memory", async () => {
    clearContentKey();
    const onUnauthorized = vi.fn();
    render(() => <NoteReadView noteId="note-001" onUnauthorized={onUnauthorized} />);
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalled(), { timeout: 1000 });
  });

  it("shows the network-error state and Try again button on a server error", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    (window as unknown as Record<string, unknown>).__mvMockFail = "server_error";
    render(() => <NoteReadView noteId="note-001" />);
    await waitFor(() => expect(screen.getByText(/Couldn't load this note/)).toBeInTheDocument(), {
      timeout: 3000,
    });
    expect(screen.getByRole("button", { name: /Try again/ })).toBeInTheDocument();
  });
});
