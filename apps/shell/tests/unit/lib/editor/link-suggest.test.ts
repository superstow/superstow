/**
 * The editor's side of link suggestions: typing `[[` reports the link being
 * typed, moving the caret out of it ends that, keys go to the list only while
 * it is open, and a choice becomes a link.
 */

import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  insertLink,
  type LinkSuggestHandlers,
  noteHeadings,
  type SuggestAt,
} from "@/lib/editor/link-suggest";
import { schema } from "@/lib/editor/schema";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { editorPlugins } from "@/lib/editor/view";

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

function setup(md: string) {
  const seen: Array<SuggestAt | null> = [];
  const keydown = vi.fn(() => true);
  const handlers: LinkSuggestHandlers = { update: (at) => seen.push(at), keydown };
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView(host, {
    state: EditorState.create({
      doc: markdownToDoc(md),
      schema,
      plugins: editorPlugins(() => true, undefined, handlers),
    }),
  });
  views.push(view);
  view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
  return { view, seen, keydown, last: () => seen.at(-1) ?? null };
}

function type(view: EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (f) =>
      f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)),
    );
    if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

function press(view: EditorView, key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true });
  return view.someProp("handleKeyDown", (f) => f(view, event)) ?? false;
}

describe("the link being typed", () => {
  it("is reported as it is typed, with where its brackets start", () => {
    const { view, last } = setup("See");
    type(view, " [[La");
    const at = last();
    expect(at?.link).toEqual({ kind: "note", start: 4, query: "La" });
    expect(view.state.doc.textBetween(at?.from ?? 0, at?.to ?? 0)).toBe("[[La");
  });

  it("moves to the heading stage after `#`, and ends at `|`", () => {
    const { view, last } = setup("");
    type(view, "[[Plan#Ri");
    expect(last()?.link).toMatchObject({ kind: "heading", target: "Plan", query: "Ri" });
    type(view, "|x");
    expect(last()).toBeNull();
  });

  it("ends when the caret leaves it, and is not opened by the caret alone", () => {
    const { view, last } = setup("");
    type(view, "[[La");
    expect(last()).not.toBeNull();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    expect(last()).toBeNull();
    view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
    expect(last()).toBeNull();
  });

  it("is not opened by a rewrite from elsewhere, kept out of undo history", () => {
    const { view, last } = setup("See");
    // How a rename's relink or a reload puts text in: not typing.
    const end = view.state.doc.content.size - 1;
    view.dispatch(view.state.tr.insertText(" [[La", end).setMeta("addToHistory", false));
    expect(view.state.doc.textContent).toBe("See [[La");
    expect(last()).toBeNull();
    // Typing in it afterwards is typing, and opens it.
    type(view, "u");
    expect(last()?.link).toMatchObject({ kind: "note", query: "Lau" });
  });

  it("is never in code", () => {
    const { view, last } = setup("```\nx\n```");
    type(view, "[[La");
    expect(last()).toBeNull();
  });
});

describe("keys", () => {
  it("go to the list only while a link is being typed", () => {
    const { view, keydown } = setup("");
    expect(press(view, "ArrowDown")).toBe(false);
    expect(keydown).not.toHaveBeenCalled();
    type(view, "[[La");
    expect(press(view, "ArrowDown")).toBe(true);
    expect(keydown).toHaveBeenCalledTimes(1);
  });
});

describe("insertLink", () => {
  it("replaces what was typed with the link, closing brackets too", () => {
    const { view, last } = setup("See");
    type(view, " [[La]]");
    // `]]` typed made the link already; type an open one with brackets after.
    view.dispatch(view.state.tr.insertText(" [[Pl]]"));
    const caret = view.state.doc.content.size - 3;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, caret)));
    type(view, "a");
    const at = last();
    expect(at?.link).toMatchObject({ query: "Pla" });
    view.dispatch(insertLink(view.state, at?.from ?? 0, "Launch plan"));
    expect(docToMarkdown(view.state.doc)).toBe("See [[La]] [[Launch plan]]");
    expect(view.state.selection.from).toBe(view.state.doc.content.size - 1);
  });
});

describe("noteHeadings", () => {
  it("lists a note's headings as their text, not ones in code", () => {
    const md = "# Intro\n\nText\n\n## *Risks* ahead\n\n```\n# not one\n```\n\n### Next";
    expect(noteHeadings(md)).toEqual(["Intro", "Risks ahead", "Next"]);
  });
});
