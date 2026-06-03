import type { Node } from "prosemirror-model";
import { EditorState, TextSelection } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import { findSectionTrigger } from "@/components/composing/InstructionsEditor";
import { composerSchema } from "@/lib/editor/composer-schema";

function refNode(): Node {
  return composerSchema.node("ref", {
    target_note_id: "note-x",
    section_id: null,
    display_label: "X",
  });
}

// Builds a state whose single paragraph holds `content`, cursor at the end.
function stateWith(content: Node[]): EditorState {
  const doc = composerSchema.node("doc", null, [composerSchema.node("paragraph", null, content)]);
  return EditorState.create({ schema: composerSchema, doc, selection: TextSelection.atEnd(doc) });
}

describe("findSectionTrigger", () => {
  it("fires for `#` immediately after a ref", () => {
    const trigger = findSectionTrigger(stateWith([refNode(), composerSchema.text("#")]));
    expect(trigger).not.toBeNull();
    expect(trigger?.targetNoteId).toBe("note-x");
  });

  it("fires for `#` after a ref with the one trailing space insertRef leaves", () => {
    const trigger = findSectionTrigger(stateWith([refNode(), composerSchema.text(" #")]));
    expect(trigger?.targetNoteId).toBe("note-x");
  });

  it("does not fire with two spaces between the ref and the `#`", () => {
    expect(findSectionTrigger(stateWith([refNode(), composerSchema.text("  #")]))).toBeNull();
  });

  it("does not fire when the `#` is not preceded by a ref", () => {
    expect(findSectionTrigger(stateWith([composerSchema.text("heading #")]))).toBeNull();
  });

  it("does not fire when there is no `#` at the cursor", () => {
    expect(findSectionTrigger(stateWith([refNode(), composerSchema.text(" ")]))).toBeNull();
  });

  it("does not fire for a non-empty selection", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [refNode(), composerSchema.text("#")]),
    ]);
    const state = EditorState.create({
      schema: composerSchema,
      doc,
      selection: TextSelection.create(doc, 1, 3),
    });
    expect(findSectionTrigger(state)).toBeNull();
  });

  it("reports the ref and `#` positions for stripping/markup", () => {
    const trigger = findSectionTrigger(stateWith([refNode(), composerSchema.text("#")]));
    // ref at paragraph offset 1; `#` at 2.
    expect(trigger?.refPos).toBe(1);
    expect(trigger?.hashPos).toBe(2);
  });
});
