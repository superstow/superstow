/**
 * Where a click in the blank space around a note's text puts the caret. jsdom
 * has no layout, so the text's box and the view's hit test are stubbed: what
 * is under test is how a point outside the text maps onto it.
 */

import { GapCursor } from "prosemirror-gapcursor";
import { EditorState, NodeSelection, Selection, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { schema } from "@/lib/editor/schema";
import { markdownToDoc } from "@/lib/editor/serialise";
import { selectionAtPoint } from "@/lib/editor/view";

/** The text's box on screen: 400px wide, from y 100 to y 200. */
const BOX = { left: 100, right: 500, top: 100, bottom: 200 };

function viewFor(markdown: string): EditorView {
  const state = EditorState.create({ doc: markdownToDoc(markdown), schema });
  const view = new EditorView(document.createElement("div"), { state });
  vi.spyOn(view.dom, "getBoundingClientRect").mockReturnValue({
    ...BOX,
    x: BOX.left,
    y: BOX.top,
    width: BOX.right - BOX.left,
    height: BOX.bottom - BOX.top,
    toJSON: () => ({}),
  });
  return view;
}

/** The position just after `text` in the doc. */
function endOf(view: EditorView, text: string): number {
  let found = -1;
  view.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === text) found = pos + text.length;
  });
  if (found < 0) throw new Error(`no text "${text}"`);
  return found;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("selectionAtPoint", () => {
  it("puts the caret at the end of the note for a click below the text", () => {
    const view = viewFor("First\n\nLast");
    const hit = vi.spyOn(view, "posAtCoords");
    const sel = selectionAtPoint(view, 300, 260);
    expect(sel).toBeInstanceOf(TextSelection);
    expect(sel.empty).toBe(true);
    expect(sel.head).toBe(endOf(view, "Last"));
    expect(sel.eq(Selection.atEnd(view.state.doc))).toBe(true);
    expect(hit).not.toHaveBeenCalled();
  });

  it("puts the caret on the line beside a click in the left margin", () => {
    const view = viewFor("First\n\nLast");
    const first = endOf(view, "First") - "First".length;
    const hit = vi.spyOn(view, "posAtCoords").mockReturnValue({ pos: first, inside: -1 });
    const sel = selectionAtPoint(view, 20, 120);
    // The point is moved in from the margin to the text's own edge, on the same line.
    expect(hit).toHaveBeenCalledWith({ left: BOX.left + 1, top: 120 });
    expect(sel.head).toBe(first);
    expect(sel.empty).toBe(true);
  });

  it("puts the caret on the line beside a click in the right margin", () => {
    const view = viewFor("First\n\nLast");
    const hit = vi
      .spyOn(view, "posAtCoords")
      .mockReturnValue({ pos: endOf(view, "First"), inside: -1 });
    const sel = selectionAtPoint(view, 900, 120);
    expect(hit).toHaveBeenCalledWith({ left: BOX.right - 1, top: 120 });
    expect(sel.head).toBe(endOf(view, "First"));
  });

  it("falls back to the end of the note when nothing is under the point", () => {
    const view = viewFor("First\n\nLast");
    vi.spyOn(view, "posAtCoords").mockReturnValue(null);
    expect(selectionAtPoint(view, 20, 150).head).toBe(endOf(view, "Last"));
  });

  it("puts a caret after a note that ends in a rule, so typing keeps the rule", () => {
    const view = viewFor("Text\n\n---");
    const sel = selectionAtPoint(view, 300, 260);
    expect(sel).not.toBeInstanceOf(NodeSelection);
    expect(sel).toBeInstanceOf(GapCursor);
    expect(sel.head).toBe(view.state.doc.content.size);
    const typed = view.state.apply(view.state.tr.setSelection(sel).insertText("x"));
    const blocks = typed.doc.content.content.map((node) => node.type.name);
    expect(blocks).toEqual(["paragraph", "horizontal_rule", "paragraph"]);
    expect(typed.doc.lastChild?.textContent).toBe("x");
  });

  it("puts a caret after a note that ends in a footnote definition", () => {
    const view = viewFor("Text[^1]\n\n[^1]: The note.");
    expect(view.state.doc.lastChild?.type.name).toBe("footnote_def");
    const sel = selectionAtPoint(view, 300, 260);
    expect(sel).toBeInstanceOf(GapCursor);
    expect(sel.head).toBe(view.state.doc.content.size);
  });

  it("puts the caret in text, not on the block, for a margin click beside a rule", () => {
    const view = viewFor("Before\n\n---\n\nAfter");
    let rule = -1;
    view.state.doc.forEach((node, pos) => {
      if (node.type.name === "horizontal_rule") rule = pos;
    });
    vi.spyOn(view, "posAtCoords").mockReturnValue({ pos: rule, inside: rule });
    const sel = selectionAtPoint(view, 20, 150);
    expect(sel).toBeInstanceOf(TextSelection);
    expect(sel.empty).toBe(true);
    expect(sel.head).toBe(endOf(view, "After") - "After".length);
  });

  it("puts the caret in an empty note", () => {
    const view = viewFor("");
    const sel = selectionAtPoint(view, 300, 400);
    expect(sel.empty).toBe(true);
    expect(sel.eq(Selection.atEnd(view.state.doc))).toBe(true);
  });
});
