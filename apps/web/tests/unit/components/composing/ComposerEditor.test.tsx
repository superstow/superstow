/**
 * Integration test for the composer editor + save flow.
 * Exercises the ProseMirror editor surface, debounce, and encrypt → PATCH
 * pipeline. Mirrors the pattern in NoteEditor.test.tsx.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposerEditor } from "@/components/composing/ComposerEditor";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteMetadata, NotePatchRequest, NoteSnapshot } from "@/lib/api/types";
import { adForSnapshot, decryptEnvelope } from "@/lib/crypto";
import { jsonToDoc } from "@/lib/editor/composer-serialise";
import { _resetContentCacheForTests } from "@/lib/editor/ref-content-cache";
import { _resetCacheForTests, invalidate } from "@/lib/editor/ref-resolution";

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
    _resetCacheForTests();
    _resetContentCacheForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("surfaces a token estimate of the assembled prompt in the footer", () => {
    // 12 chars of prose → ceil(12/4) = ~3 tokens; the default context
    // window (200K) shows in the budget readout. Confirms promptTokens
    // flows from the editor's assemble path into the footer.
    const body = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "hello world!" }] }],
    });
    render(() => (
      <ComposerEditor
        initialSnapshot={makeSnapshot()}
        initialBody={body}
        contentKey={CONTENT_KEY}
      />
    ));
    const tokens = screen.getByTestId("composer-footer-tokens");
    expect(tokens).toHaveTextContent("~3 / 200K tokens");
    expect(tokens.getAttribute("data-budget-state")).toBe("neutral");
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

    const body = patchSpy.mock.calls[0]?.[1] as NotePatchRequest;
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

    const secondCall = patchSpy.mock.calls[1]?.[1] as NotePatchRequest;
    expect(secondCall.previous_snapshot_id).toBe(secondId);
  });

  describe("ref chip click", () => {
    const REF_DOC = JSON.stringify({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "ref",
              attrs: {
                target_note_id: "note-target-xyz",
                section_id: null,
                display_label: "Target",
              },
            },
          ],
        },
      ],
    });

    it("fires onRefClick with the target note id on plain left click", () => {
      const onRefClick = vi.fn();
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
          onRefClick={onRefClick}
        />
      ));
      const chip = screen.getByTestId("ref-chip");
      fireEvent.click(chip, { button: 0 });
      expect(onRefClick).toHaveBeenCalledWith("note-target-xyz");
    });

    it("does not fire onRefClick for modifier-clicks (so browser can open in new tab)", () => {
      const onRefClick = vi.fn();
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
          onRefClick={onRefClick}
        />
      ));
      const chip = screen.getByTestId("ref-chip");
      fireEvent.click(chip, { button: 0, metaKey: true });
      fireEvent.click(chip, { button: 0, ctrlKey: true });
      fireEvent.click(chip, { button: 0, shiftKey: true });
      expect(onRefClick).not.toHaveBeenCalled();
    });

    it("does not crash when no onRefClick is provided", () => {
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
        />
      ));
      const chip = screen.getByTestId("ref-chip");
      expect(() => fireEvent.click(chip, { button: 0 })).not.toThrow();
    });

    it("clicking a chip does not trigger a save (no doc change)", async () => {
      const onRefClick = vi.fn();
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
          onRefClick={onRefClick}
        />
      ));
      fireEvent.click(screen.getByTestId("ref-chip"), { button: 0 });
      await vi.advanceTimersByTimeAsync(2000);
      expect(patchSpy).not.toHaveBeenCalled();
    });

    it("fires onRefClick on Enter key for keyboard accessibility", () => {
      const onRefClick = vi.fn();
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
          onRefClick={onRefClick}
        />
      ));
      fireEvent.keyDown(screen.getByTestId("ref-chip"), { key: "Enter" });
      expect(onRefClick).toHaveBeenCalledWith("note-target-xyz");
    });

    it("fires onRefClick on Space key for keyboard accessibility", () => {
      const onRefClick = vi.fn();
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
          onRefClick={onRefClick}
        />
      ));
      fireEvent.keyDown(screen.getByTestId("ref-chip"), { key: " " });
      expect(onRefClick).toHaveBeenCalledWith("note-target-xyz");
    });

    it("updates the chip label when availableNotes is updated with a renamed target", async () => {
      function makeMeta(path: string | null): NoteMetadata {
        return {
          note_id: "note-target-xyz",
          type: "reference",
          title_ciphertext: "",
          path,
          frontmatter: {},
          structure: null,
          created_at: "2026-05-19T00:00:00Z",
          updated_at: "2026-05-19T00:00:00Z",
          deleted_at: null,
        };
      }
      const [notes, setNotes] = createSignal<ReadonlyArray<NoteMetadata>>([
        makeMeta("stuff/old-name"),
      ]);
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
          availableNotes={notes()}
        />
      ));
      // Chip text reflects the cache (current path tail), not the stored
      // display_label which was "Target".
      const chip = screen.getByTestId("ref-chip");
      expect(chip.textContent).toBe("@old-name");

      setNotes([makeMeta("stuff/new-name")]);
      await waitFor(() => expect(chip.textContent).toBe("@new-name"));
    });

    it("preserves the stored display_label when target is not in availableNotes", () => {
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
          availableNotes={[]}
        />
      ));
      // Cache has no entry for the target id, so the chip falls back to
      // the display_label baked into the doc at insertion time.
      expect(screen.getByTestId("ref-chip").textContent).toBe("@Target");
    });

    it("paints data-state=danger on the chip when the target note is absent from availableNotes", async () => {
      // No availableNotes supplied → the doc-walk effect calls
      // ensureResolution with meta=null → cache writes `not_found`
      // synchronously → repaintAllChips picks up `danger`.
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
        />
      ));
      const chip = screen.getByTestId("ref-chip");
      await waitFor(() => expect(chip.getAttribute("data-state")).toBe("danger"));
      expect(chip.getAttribute("title")).toContain("note not found");
    });

    it("displays the section_id anchor in the chip text when set", () => {
      const REF_WITH_SECTION = JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "ref",
                attrs: {
                  target_note_id: "note-target-xyz",
                  section_id: "decision",
                  display_label: "design-doc",
                },
              },
            ],
          },
        ],
      });
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_WITH_SECTION}
          contentKey={CONTENT_KEY}
        />
      ));
      const chip = screen.getByTestId("ref-chip");
      expect(chip.textContent).toBe("@design-doc#decision");
      expect(chip.getAttribute("data-section-id")).toBe("decision");
    });

    it("exposes role=link, tabindex, and a title for accessibility", () => {
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
        />
      ));
      const chip = screen.getByTestId("ref-chip");
      expect(chip.getAttribute("role")).toBe("link");
      expect(chip.getAttribute("tabindex")).toBe("0");
      // The chip's tooltip / aria-label start with the same human prefix
      // and include the target name; the cache-driven state suffix (e.g.
      // " — note not found" when meta is absent) is asserted separately
      // in the content-cache tests below.
      expect(chip.getAttribute("title")).toMatch(/^Open referenced note: Target/);
      expect(chip.getAttribute("aria-label")).toMatch(/^Open referenced note Target/);
    });

    it("reverts the chip label to display_label after invalidate evicts the cache entry", async () => {
      function makeMeta(path: string): NoteMetadata {
        return {
          note_id: "note-target-xyz",
          type: "reference",
          title_ciphertext: "",
          path,
          frontmatter: {},
          structure: null,
          created_at: "2026-05-19T00:00:00Z",
          updated_at: "2026-05-19T00:00:00Z",
          deleted_at: null,
        };
      }
      const [notes, setNotes] = createSignal<ReadonlyArray<NoteMetadata>>([
        makeMeta("stuff/cached-name"),
      ]);
      render(() => (
        <ComposerEditor
          initialSnapshot={makeSnapshot()}
          initialBody={REF_DOC}
          contentKey={CONTENT_KEY}
          availableNotes={notes()}
        />
      ));
      const chip = screen.getByTestId("ref-chip");
      expect(chip.textContent).toBe("@cached-name");

      // Simulate the WS note.updated/deleted path: invalidate evicts the
      // cache entry, then a subsequent availableNotes change (which the
      // store would emit alongside the WS event) drives the refresh
      // effect. The chip falls back to the authored display_label.
      invalidate("note-target-xyz");
      setNotes([]);
      await waitFor(() => expect(chip.textContent).toBe("@Target"));
    });
  });
});
