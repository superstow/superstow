import { EditorState, TextSelection } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import { blockMarkdown, currentBlockRange } from "@/lib/editor/blocks";
import { schema } from "@/lib/editor/schema";
import { markdownToDoc } from "@/lib/editor/serialise";

function stateAt(markdown: string, textInside: string): EditorState {
  const doc = markdownToDoc(markdown);
  let pos = -1;
  doc.descendants((node, at) => {
    if (pos === -1 && node.isText && node.text?.includes(textInside)) {
      pos = at + (node.text?.indexOf(textInside) ?? 0) + 1;
    }
  });
  const state = EditorState.create({ doc, schema });
  return state.apply(state.tr.setSelection(TextSelection.create(doc, pos)));
}

describe("currentBlockRange", () => {
  it("is the top-level block holding the cursor, even inside a list", () => {
    const state = stateAt("First paragraph.\n\n- one\n- two\n\nLast.", "two");
    const range = currentBlockRange(state);
    expect(range).not.toBeNull();
    const node = state.doc.nodeAt(range?.from ?? 0);
    expect(node?.type.name).toBe("bullet_list");
  });

  it("is a paragraph when the cursor is in one", () => {
    const state = stateAt("First paragraph.\n\nLast.", "Last");
    expect(state.doc.nodeAt(currentBlockRange(state)?.from ?? 0)?.textContent).toBe("Last.");
  });
});

describe("blockMarkdown", () => {
  it("copies one block as the Markdown the note saves", () => {
    const doc = markdownToDoc("Intro.\n\n- [ ] task one\n- [x] task two\n\nOutro.");
    const list = doc.child(1);
    expect(blockMarkdown(list)).toBe("- [ ] task one\n- [x] task two");
  });
});
