/**
 * A click in the blank space of the editing surface starts editing: below the
 * text it puts the caret at the end of the note, beside a line on that line.
 * Clicks on the title, the meta line, cards and controls are left alone, as is
 * a drag that selected something.
 *
 * jsdom has no layout, so the text's box is stubbed: the body starts at y 300
 * and its text ends at y 340, between x 100 and x 500.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NoteEditor } from "@/components/notes/NoteEditor";
import type { NoteEmbeds } from "@/components/notes/note-links";
import type { DecryptedSnapshot } from "@/lib/transport";

const noEmbeds: NoteEmbeds = {
  hostId: () => null,
  resolve: () => null,
  text: () => ({ kind: "none" }),
  load: () => {},
  open: () => {},
  changed: () => 0,
};

const TEXT_BOX = { left: 100, right: 500, top: 300, bottom: 340 };

function makeSnapshot(body: string): DecryptedSnapshot {
  return { noteId: "note-blank-click", snapshotId: "snap-1", opCount: 0, body };
}

function rect(box: { left: number; right: number; top: number; bottom: number }): DOMRect {
  return {
    ...box,
    x: box.left,
    y: box.top,
    width: box.right - box.left,
    height: box.bottom - box.top,
    toJSON: () => ({}),
  };
}

/** Render a note, lay its body out at TEXT_BOX, and hand back its parts. */
function renderNote(body: string) {
  render(() => (
    <NoteEditor
      initialSnapshot={makeSnapshot(body)}
      structure={null}
      title={() => <input aria-label="Title" value="A note" />}
      meta={<span data-testid="meta">Notes / A note</span>}
    />
  ));
  const surface = screen.getByTestId("note-editor-surface");
  const editable = surface.querySelector<HTMLElement>("[contenteditable]");
  if (!editable) throw new Error("editor contenteditable not found");
  const scroll = surface.closest<HTMLElement>("[data-component='document-scroll']");
  if (!scroll) throw new Error("document scroll not found");
  // The body's box runs on below the text (it has a minimum height).
  vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
    rect({ ...TEXT_BOX, bottom: TEXT_BOX.top + 256 }),
  );
  vi.spyOn(editable, "getBoundingClientRect").mockReturnValue(rect(TEXT_BOX));
  return { surface, editable, scroll };
}

/** Where the caret is: the text it sits in and its offset there. */
function caret(): { text: string | null; offset: number } {
  const sel = window.getSelection();
  return { text: sel?.anchorNode?.textContent ?? null, offset: sel?.anchorOffset ?? -1 };
}

afterEach(() => {
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});

describe("NoteEditor blank-space clicks", () => {
  it("puts the caret at the end of the note for a click below the text", () => {
    const { scroll, editable } = renderNote("First\n\nLast");
    fireEvent.click(scroll, { clientX: 300, clientY: 700 });
    expect(document.activeElement).toBe(editable);
    expect(caret()).toEqual({ text: "Last", offset: 4 });
  });

  it("starts editing an empty note from a click well below the title", () => {
    const { scroll, editable } = renderNote("");
    fireEvent.click(scroll, { clientX: 300, clientY: 900 });
    expect(document.activeElement).toBe(editable);
  });

  it("takes a click on the body's own blank box below the text", () => {
    const { surface, editable } = renderNote("First\n\nLast");
    fireEvent.click(surface, { clientX: 300, clientY: 400 });
    expect(document.activeElement).toBe(editable);
    expect(caret()).toEqual({ text: "Last", offset: 4 });
  });

  it("puts the caret on the line beside a click in the margin", () => {
    const { scroll, editable } = renderNote("First\n\nLast");
    // "First" starts at position 1 in the doc.
    const hit = vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue({
      pos: 1,
      inside: -1,
    });
    fireEvent.click(scroll, { clientX: 20, clientY: 310 });
    expect(hit).toHaveBeenCalledWith({ left: TEXT_BOX.left + 1, top: 310 });
    expect(document.activeElement).toBe(editable);
    expect(caret()).toEqual({ text: "First", offset: 0 });
  });

  it("leaves a click above the text to the title, meta line and cards", () => {
    const { scroll, editable } = renderNote("First");
    const hit = vi.spyOn(EditorView.prototype, "posAtCoords").mockReturnValue({
      pos: 1,
      inside: -1,
    });
    fireEvent.click(scroll, { clientX: 20, clientY: 120 });
    expect(document.activeElement).not.toBe(editable);
    fireEvent.click(screen.getByTestId("meta"), { clientX: 200, clientY: 200 });
    expect(document.activeElement).not.toBe(editable);
    expect(hit).not.toHaveBeenCalled();
  });

  it("leaves a click on a control alone, wherever it is", () => {
    const { editable } = renderNote("First");
    const title = screen.getByRole("textbox", { name: "Title" });
    // Even at a point below the text, a control keeps its own click.
    fireEvent.click(title, { clientX: 300, clientY: 700 });
    expect(document.activeElement).not.toBe(editable);
  });

  it("leaves a click inside the text to the editor", () => {
    const { editable } = renderNote("First\n\nLast");
    const first = screen.getByText("First");
    fireEvent.click(first, { clientX: 300, clientY: 700 });
    // The editor's own mouse handling places the caret there; this click is
    // not moved to the end of the note.
    expect(caret().text).not.toBe("Last");
    expect(editable.contains(first)).toBe(true);
  });

  it("leaves a drag that selected something alone", () => {
    const { scroll, editable } = renderNote("First\n\nLast");
    const text = screen.getByText("First").firstChild as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 3);
    window.getSelection()?.removeAllRanges();
    window.getSelection()?.addRange(range);
    fireEvent.click(scroll, { clientX: 300, clientY: 700 });
    expect(document.activeElement).not.toBe(editable);
    expect(window.getSelection()?.toString()).toBe("Fir");
  });

  it("ignores a click with a button other than the main one", () => {
    const { scroll, editable } = renderNote("First");
    fireEvent.click(scroll, { clientX: 300, clientY: 700, button: 1 });
    expect(document.activeElement).not.toBe(editable);
  });
});

describe("NoteEditor link clicks", () => {
  it("leaves a click on a link to the link, which opens it", () => {
    render(() => (
      <NoteEditor
        initialSnapshot={makeSnapshot("See [[Launch plan|the plan]] here")}
        structure={null}
        links={{ resolves: () => () => true, open: () => {}, embeds: noEmbeds }}
      />
    ));
    const surface = screen.getByTestId("note-editor-surface");
    const link = surface.querySelector<HTMLElement>(".mv-wikilink");
    if (!link) throw new Error("link not rendered");
    expect(link.textContent).toBe("the plan");
    const focusAt = vi.spyOn(EditorView.prototype, "posAtCoords");
    fireEvent.click(link, { clientX: 150, clientY: 310 });
    // The page's blank-click handler leaves it alone: it is part of the text,
    // so the editor's own click handling (wikilinks.test.ts) opens it.
    expect(focusAt).not.toHaveBeenCalled();
  });
});
