import { EditorState, TextSelection } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import { _internal } from "@/lib/editor/composer-placeholder";
import { composerSchema } from "@/lib/editor/composer-schema";
import { emptyComposerDoc } from "@/lib/editor/composer-serialise";

const { isVisuallyEmpty } = _internal;

function stateFromDoc(doc = emptyComposerDoc()): EditorState {
  return EditorState.create({
    doc,
    schema: composerSchema,
    selection: TextSelection.create(doc, 1),
  });
}

describe("composer-placeholder isVisuallyEmpty", () => {
  it("is true for a fresh emptyComposerDoc()", () => {
    expect(isVisuallyEmpty(stateFromDoc())).toBe(true);
  });

  it("is false when the single paragraph has any text", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("x")]),
    ]);
    expect(isVisuallyEmpty(stateFromDoc(doc))).toBe(false);
  });

  it("is false when the doc has more than one block", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph"),
      composerSchema.node("paragraph"),
    ]);
    expect(isVisuallyEmpty(stateFromDoc(doc))).toBe(false);
  });

  it("is false when the only block is a heading (user committed to structure)", () => {
    const doc = composerSchema.node("doc", null, [composerSchema.node("heading", { level: 1 })]);
    expect(isVisuallyEmpty(stateFromDoc(doc))).toBe(false);
  });

  it("is false when the only block is a code_block (user committed to structure)", () => {
    const doc = composerSchema.node("doc", null, [composerSchema.node("code_block")]);
    expect(isVisuallyEmpty(stateFromDoc(doc))).toBe(false);
  });

  it("is false when the paragraph contains a ref atom (no visible text, but content present)", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [
        composerSchema.node("ref", {
          target_note_id: "note-a",
          section_id: null,
          display_label: "x",
        }),
      ]),
    ]);
    expect(isVisuallyEmpty(stateFromDoc(doc))).toBe(false);
  });
});
