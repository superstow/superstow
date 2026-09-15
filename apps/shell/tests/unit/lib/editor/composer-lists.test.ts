import type { InputRule } from "prosemirror-inputrules";
import type { Node } from "prosemirror-model";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import { docToPrompt } from "@/lib/editor/composer-export";
import { listInputRules, listKeymap } from "@/lib/editor/composer-marks";
import { composerSchema as S } from "@/lib/editor/composer-schema";
import { docToJson, jsonToDoc } from "@/lib/editor/composer-serialise";
import { assemblePrompt } from "@/lib/editor/wrapper-format";

// Reuse the @internal-but-real `handler` access pattern from the marks test.
type InputRuleHandler = (
  state: EditorState,
  match: RegExpMatchArray,
  start: number,
  end: number,
) => Transaction | null;
function handlerOf(rule: InputRule): InputRuleHandler {
  return (rule as unknown as { handler: InputRuleHandler }).handler;
}

function li(text: string): Node {
  return S.node("list_item", null, [S.node("paragraph", null, text ? [S.text(text)] : [])]);
}
function bullet(...texts: string[]): Node {
  return S.node("bullet_list", null, texts.map(li));
}
function ordered(order: number, ...texts: string[]): Node {
  return S.node("ordered_list", { order }, texts.map(li));
}
function docOf(...blocks: Node[]): Node {
  return S.node("doc", null, blocks);
}

describe("list input rules", () => {
  // Paragraph holding `text`, cursor at end — the state the rule sees
  // when the user types the trigger's trailing space.
  function paragraphState(text: string): EditorState {
    const doc = docOf(S.node("paragraph", null, [S.text(text)]));
    return EditorState.create({
      doc,
      schema: S,
      selection: TextSelection.create(doc, doc.content.size - 1),
    });
  }

  it("`- ` wraps the paragraph in a bullet list", () => {
    const rule = listInputRules(S)[0] as InputRule;
    const state = paragraphState("- ");
    const match = /^\s*([-*])\s$/.exec("- ") as RegExpMatchArray;
    const tr = handlerOf(rule)(state, match, 1, 3);
    expect(tr).not.toBeNull();
    expect(state.apply(tr as Transaction).doc.firstChild?.type.name).toBe("bullet_list");
  });

  it("`* ` also wraps in a bullet list", () => {
    const rule = listInputRules(S)[0] as InputRule;
    const state = paragraphState("* ");
    const match = /^\s*([-*])\s$/.exec("* ") as RegExpMatchArray;
    const tr = handlerOf(rule)(state, match, 1, 3);
    expect(state.apply(tr as Transaction).doc.firstChild?.type.name).toBe("bullet_list");
  });

  it("`3. ` wraps in an ordered list starting at 3", () => {
    const rule = listInputRules(S)[1] as InputRule;
    const state = paragraphState("3. ");
    const match = /^(\d+)\.\s$/.exec("3. ") as RegExpMatchArray;
    const tr = handlerOf(rule)(state, match, 1, 4);
    const block = state.apply(tr as Transaction).doc.firstChild;
    expect(block?.type.name).toBe("ordered_list");
    expect(block?.attrs.order).toBe(3);
  });
});

describe("list keymap", () => {
  const map = listKeymap(S);
  const enter = map.Enter;
  const tab = map.Tab;
  if (!enter || !tab) throw new Error("list keymap missing Enter/Tab");

  it("Enter splits the current list item", () => {
    const doc = docOf(bullet("first"));
    // Cursor at end of "first" (inside the item's paragraph).
    const state = EditorState.create({
      doc,
      schema: S,
      selection: TextSelection.atEnd(doc),
    });
    let tr: Transaction | undefined;
    const handled = enter(state, (t) => {
      tr = t;
    });
    expect(handled).toBe(true);
    const next = state.apply(tr as Transaction);
    expect(next.doc.firstChild?.childCount).toBe(2); // two list items now
  });

  it("Enter returns false outside a list (falls through to default split)", () => {
    const doc = docOf(S.node("paragraph", null, [S.text("plain")]));
    const state = EditorState.create({ doc, schema: S, selection: TextSelection.atEnd(doc) });
    expect(enter(state, () => {})).toBe(false);
  });

  it("Tab returns false outside a list (so focus can leave the editor)", () => {
    const doc = docOf(S.node("paragraph", null, [S.text("plain")]));
    const state = EditorState.create({ doc, schema: S, selection: TextSelection.atEnd(doc) });
    expect(tab(state, () => {})).toBe(false);
  });
});

describe("list rendering (docToPrompt)", () => {
  it("renders a bullet list with `- ` markers", () => {
    expect(docToPrompt(docOf(bullet("alpha", "beta")))).toBe("- alpha\n- beta");
  });

  it("renders an ordered list numbered from its `order` attr", () => {
    expect(docToPrompt(docOf(ordered(1, "one", "two")))).toBe("1. one\n2. two");
    expect(docToPrompt(docOf(ordered(3, "c", "d")))).toBe("3. c\n4. d");
  });

  it("indents a nested sub-list by two spaces", () => {
    const nested = S.node("doc", null, [
      S.node("bullet_list", null, [
        S.node("list_item", null, [
          S.node("paragraph", null, [S.text("parent")]),
          S.node("bullet_list", null, [li("child")]),
        ]),
      ]),
    ]);
    expect(docToPrompt(nested)).toBe("- parent\n  - child");
  });

  it("inlines a ref inside a list item as its breadcrumb", () => {
    const doc = S.node("doc", null, [
      S.node("bullet_list", null, [
        S.node("list_item", null, [
          S.node("paragraph", null, [
            S.text("see "),
            S.node("ref", { target_note_id: "n1", section_id: null, display_label: "spec" }),
          ]),
        ]),
      ]),
    ]);
    expect(docToPrompt(doc)).toBe("- see @spec");
  });

  it("separates a list from surrounding paragraphs with a blank line", () => {
    const doc = docOf(
      S.node("paragraph", null, [S.text("intro")]),
      bullet("a"),
      S.node("paragraph", null, [S.text("outro")]),
    );
    expect(docToPrompt(doc)).toBe("intro\n\n- a\n\noutro");
  });
});

describe("list rendering across wrapper formats", () => {
  const doc = docOf(ordered(1, "step one", "step two"));
  const noResolve = {
    resolveRef: () => null,
    resolveName: () => null,
  };

  it("renders the same markdown-style list in xml / markdown / plain", () => {
    const expected = "1. step one\n2. step two";
    for (const wrapperFormat of ["xml", "markdown", "plain"] as const) {
      expect(assemblePrompt(doc, { wrapperFormat, ...noResolve })).toBe(expected);
    }
  });

  it("puts the list in the JSON envelope's prompt string", () => {
    const out = assemblePrompt(doc, { wrapperFormat: "json", ...noResolve });
    const parsed = JSON.parse(out) as { prompt: string; references: unknown[] };
    expect(parsed.prompt).toBe("1. step one\n2. step two");
  });
});

describe("list serialisation round-trip", () => {
  it("round-trips a doc containing bullet + ordered lists", () => {
    const doc = docOf(bullet("a", "b"), ordered(2, "c"));
    const restored = jsonToDoc(docToJson(doc));
    expect(restored.toJSON()).toEqual(doc.toJSON());
  });

  it("rejects an envelope with a non-positive ordered_list order", () => {
    const envelope = JSON.stringify({
      schemaVersion: 2,
      doc: {
        type: "doc",
        content: [
          {
            type: "ordered_list",
            attrs: { order: -1 },
            content: [{ type: "list_item", content: [{ type: "paragraph", content: [] }] }],
          },
        ],
      },
    });
    expect(() => jsonToDoc(envelope)).toThrow();
  });
});
