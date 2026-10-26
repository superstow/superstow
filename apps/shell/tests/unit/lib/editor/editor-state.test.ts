/**
 * Unit tests for the editor-state bridge — the plain snapshot the WYSIWYG
 * toolbar reads to drive its active/disabled styling. Builds EditorStates from
 * Markdown (the same parser the editor uses) and asserts the derived snapshot.
 */

import { history } from "prosemirror-history";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { describe, expect, it } from "vitest";
import { schema } from "@/lib/editor/schema";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { editorPlugins, readEditorState } from "@/lib/editor/view";

function stateFromMarkdown(md: string, selectAll = false): EditorState {
  const doc = markdownToDoc(md);
  let state = EditorState.create({ doc, schema, plugins: [history()] });
  if (selectAll && doc.content.size > 2) {
    const sel = TextSelection.create(doc, 1, doc.content.size - 1);
    state = state.apply(state.tr.setSelection(sel));
  }
  return state;
}

describe("readEditorState", () => {
  it("detects heading levels 1–3", () => {
    expect(readEditorState(stateFromMarkdown("# Title")).block).toBe("heading1");
    expect(readEditorState(stateFromMarkdown("## Title")).block).toBe("heading2");
    expect(readEditorState(stateFromMarkdown("### Title")).block).toBe("heading3");
  });

  it("reports headings beyond level 3 as other", () => {
    expect(readEditorState(stateFromMarkdown("#### Title")).block).toBe("other");
  });

  it("detects a plain paragraph with no active marks", () => {
    const snap = readEditorState(stateFromMarkdown("hello world"));
    expect(snap.block).toBe("paragraph");
    expect(snap.marks).toEqual({ strong: false, em: false, code: false, link: false });
    expect(snap.list).toBeNull();
    expect(snap.blockquote).toBe(false);
  });

  it("detects bullet and ordered lists", () => {
    expect(readEditorState(stateFromMarkdown("- one")).list).toBe("bullet");
    expect(readEditorState(stateFromMarkdown("1. one")).list).toBe("ordered");
  });

  it("detects a blockquote", () => {
    expect(readEditorState(stateFromMarkdown("> quoted")).blockquote).toBe(true);
  });

  it("detects a code block", () => {
    expect(readEditorState(stateFromMarkdown("```\ncode\n```")).block).toBe("code_block");
  });

  it("detects active inline marks across a selection", () => {
    expect(readEditorState(stateFromMarkdown("**bold**", true)).marks.strong).toBe(true);
    expect(readEditorState(stateFromMarkdown("*italic*", true)).marks.em).toBe(true);
    expect(readEditorState(stateFromMarkdown("`code`", true)).marks.code).toBe(true);
  });

  it("reports undo/redo unavailable on a fresh state", () => {
    const snap = readEditorState(stateFromMarkdown("hello"));
    expect(snap.can.undo).toBe(false);
    expect(snap.can.redo).toBe(false);
  });
});

describe("typing", () => {
  it("keeps the bullet marker typed, so the note saves as written", () => {
    const host = document.createElement("div");
    const view = new EditorView(host, {
      state: EditorState.create({
        doc: markdownToDoc(""),
        schema,
        plugins: editorPlugins(() => true),
      }),
    });
    view.dispatch(view.state.tr.insertText("+"));
    const at = view.state.selection.from;
    // Input rules fire on typed text, which arrives through handleTextInput.
    view.someProp("handleTextInput", (f) =>
      f(view, at, at, " ", () => view.state.tr.insertText(" ")),
    );
    view.dispatch(view.state.tr.insertText("item"));
    expect(docToMarkdown(view.state.doc)).toBe("+ item");
    view.destroy();
  });
});
