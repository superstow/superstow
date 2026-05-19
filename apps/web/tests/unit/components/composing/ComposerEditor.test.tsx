/**
 * Integration test for the composer editor + save flow.
 * Exercises the ProseMirror editor surface, debounce, and encrypt → PATCH
 * pipeline. Mirrors the pattern in NoteEditor.test.tsx.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerEditor } from "@/components/composing/ComposerEditor";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NotePatchRequest, NoteSnapshot } from "@/lib/api/types";
import { adForSnapshot, decryptEnvelope } from "@/lib/crypto";
import { jsonToDoc } from "@/lib/editor/composer-serialise";

const CONTENT_KEY = new Uint8Array(32).fill(0x7a);
const NOTE_ID = "composer-test";
const INITIAL_SNAPSHOT_ID = "snap-composer-initial";

function makeSnapshot(ciphertext = ""): NoteSnapshot {
  return {
    note_id: NOTE_ID,
    snapshot_id: INITIAL_SNAPSHOT_ID,
    ciphertext,
    nonce: "",
    associated_data: "",
    op_count: 0,
    created_at: "2026-05-19T00:00:00Z",
  };
}

function typeInEditor(text: string) {
  const surface = screen.getByTestId("composer-editor-surface");
  const editable = surface.querySelector<HTMLElement>("[contenteditable]");
  if (!editable) throw new Error("editor contenteditable not found");
  editable.focus();
  editable.textContent = (editable.textContent ?? "") + text;
  fireEvent.input(editable, { bubbles: true });
}

describe("ComposerEditor", () => {
  // biome-ignore lint/suspicious/noExplicitAny: vi.SpyInstance generic gymnastics
  let patchSpy: any;

  beforeEach(() => {
    vi.useFakeTimers();
    patchSpy = vi.spyOn(api.notes, "patch");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("mounts with an empty doc for a fresh composer (null initialBody)", () => {
    render(() => (
      <ComposerEditor
        initialSnapshot={makeSnapshot()}
        initialBody={null}
        contentKey={CONTENT_KEY}
      />
    ));
    const surface = screen.getByTestId("composer-editor-surface");
    const editable = surface.querySelector("[contenteditable]");
    expect(editable).toBeTruthy();
  });

  it("encrypts as doc JSON and PATCHes after debounce", async () => {
    patchSpy.mockImplementation(async (_id: string, body: NotePatchRequest) => ({
      ...body.snapshot,
      note_id: NOTE_ID,
      created_at: "2026-05-19T00:00:01Z",
    }));

    render(() => (
      <ComposerEditor
        initialSnapshot={makeSnapshot()}
        initialBody={null}
        contentKey={CONTENT_KEY}
      />
    ));

    typeInEditor("hello composer");
    expect(patchSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));

    const body = patchSpy.mock.calls[0]![1] as NotePatchRequest;
    expect(body.previous_snapshot_id).toBe(INITIAL_SNAPSHOT_ID);

    const ad = adForSnapshot(NOTE_ID, body.snapshot.snapshot_id);
    const plain = decryptEnvelope(body.snapshot.ciphertext, CONTENT_KEY, ad);
    const json = new TextDecoder().decode(plain);

    // The decrypted payload is valid composer doc JSON containing the text
    const doc = jsonToDoc(json);
    expect(doc.textContent).toContain("hello composer");
  });

  it("collapses rapid keystrokes into one PATCH", async () => {
    patchSpy.mockResolvedValue({ ...makeSnapshot(), snapshot_id: "snap-2" });

    render(() => (
      <ComposerEditor
        initialSnapshot={makeSnapshot()}
        initialBody={null}
        contentKey={CONTENT_KEY}
      />
    ));

    typeInEditor("a");
    typeInEditor("b");
    typeInEditor("c");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
  });

  it("shows conflict banner and calls onConflictReload on 409", async () => {
    patchSpy.mockRejectedValue(new ApiErrorResponse(409, { code: "conflict", message: "stale" }));
    const onConflictReload = vi.fn();

    render(() => (
      <ComposerEditor
        initialSnapshot={makeSnapshot()}
        initialBody={null}
        contentKey={CONTENT_KEY}
        onConflictReload={onConflictReload}
      />
    ));

    typeInEditor("some text");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText(/changed elsewhere/i)).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: /reload/i }));
    expect(onConflictReload).toHaveBeenCalled();
  });

  it("chains snapshot_ids correctly across successive saves", async () => {
    const secondId = "snap-composer-2";
    patchSpy
      .mockResolvedValueOnce({ ...makeSnapshot(), snapshot_id: secondId })
      .mockResolvedValueOnce({ ...makeSnapshot(), snapshot_id: "snap-composer-3" });

    render(() => (
      <ComposerEditor
        initialSnapshot={makeSnapshot()}
        initialBody={null}
        contentKey={CONTENT_KEY}
      />
    ));

    typeInEditor("first");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));

    typeInEditor(" second");
    await vi.advanceTimersByTimeAsync(1500);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));

    const secondCall = patchSpy.mock.calls[1]![1] as NotePatchRequest;
    expect(secondCall.previous_snapshot_id).toBe(secondId);
  });
});
