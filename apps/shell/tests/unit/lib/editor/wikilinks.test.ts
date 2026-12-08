/**
 * Links in the editor: typing one makes it, a click opens it, Enter edits it
 * as text that becomes a link again when the caret leaves it, an unresolved
 * one is marked, and a rename's rewrite lands in the open doc.
 */

import type { Node } from "prosemirror-model";
import { EditorState, NodeSelection, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { schema } from "@/lib/editor/schema";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { loadMarkdown, spliceMarkdown } from "@/lib/editor/splice";
import { createEditor, editorPlugins } from "@/lib/editor/view";
import {
  refreshLinks,
  relinkDoc,
  scrollToHeading,
  type WikilinkHandlers,
} from "@/lib/editor/wikilinks";
import { relinkText } from "@/lib/notes/text-links";

const views: EditorView[] = [];
afterEach(() => {
  for (const v of views.splice(0)) v.destroy();
});

function viewOf(md: string | Node, links?: WikilinkHandlers): EditorView {
  const host = document.createElement("div");
  document.body.append(host);
  const view = new EditorView(host, {
    state: EditorState.create({
      doc: typeof md === "string" ? markdownToDoc(md) : md,
      schema,
      plugins: editorPlugins(() => true, links),
    }),
  });
  views.push(view);
  return view;
}

/** Type `text` at the caret, one character at a time, as the browser does. */
function type(view: EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection;
    const handled = view.someProp("handleTextInput", (f) =>
      f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)),
    );
    if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
  }
}

function caretAtEnd(view: EditorView) {
  view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
}

function press(view: EditorView, key: string, mods: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, ...mods });
  return view.someProp("handleKeyDown", (f) => f(view, event)) ?? false;
}

function linkPos(view: EditorView): number {
  let at = -1;
  view.state.doc.descendants((node, pos) => {
    if (at < 0 && node.type === schema.nodes.wikilink) at = pos;
    return at < 0;
  });
  return at;
}

const handlers = (over: Partial<WikilinkHandlers> = {}): WikilinkHandlers => ({
  resolves: () => true,
  open: vi.fn(),
  ...over,
});

describe("typing a link", () => {
  it("makes a link that saves unescaped", () => {
    const view = viewOf("See");
    caretAtEnd(view);
    type(view, " [[Launch plan]]");
    expect(linkPos(view)).toBeGreaterThan(0);
    expect(docToMarkdown(view.state.doc)).toBe("See [[Launch plan]]");
  });

  it("keeps an alias and a heading as typed", () => {
    const view = viewOf("");
    type(view, "[[Plan#Goals|the plan]] next");
    expect(docToMarkdown(view.state.doc)).toBe("[[Plan#Goals|the plan]] next");
  });

  it("leaves code, embeds and escaped brackets as text", () => {
    const code = viewOf("```\nx\n```");
    caretAtEnd(code);
    type(code, "[[a]]");
    expect(linkPos(code)).toBe(-1);

    const span = viewOf("`x`");
    span.dispatch(span.state.tr.setSelection(TextSelection.create(span.state.doc, 2)));
    type(span, "[[a]]");
    expect(linkPos(span)).toBe(-1);

    const embed = viewOf("");
    type(embed, "![[a]]");
    expect(linkPos(embed)).toBe(-1);
  });

  it("does not regress the escaped ! before a link", () => {
    const view = viewOf("");
    type(view, "wow![[x]]");
    // `!` right before `[[` reads as an embed, so nothing is made.
    expect(linkPos(view)).toBe(-1);
    const typed = viewOf("wow!");
    caretAtEnd(typed);
    type(typed, " [[x]]");
    expect(docToMarkdown(typed.state.doc)).toBe("wow! [[x]]");
    // A link made next to a `!` still saves with the `!` escaped.
    const { from } = typed.state.selection;
    typed.dispatch(typed.state.tr.delete(from - 2, from - 1));
    expect(docToMarkdown(typed.state.doc)).toBe("wow\\![[x]]");
  });
});

describe("opening a link", () => {
  it("hands a click on a link to open, with its inner text", () => {
    const open = vi.fn();
    const view = viewOf("See [[Plan|the plan]]", handlers({ open }));
    const pos = linkPos(view);
    const dom = view.nodeDOM(pos) as HTMLElement;
    const node = view.state.doc.nodeAt(pos);
    if (!node) throw new Error("no link");
    const handled = view.someProp("handleClickOn", (f) =>
      f(view, pos, node, pos, new MouseEvent("click", { button: 0 }), true),
    );
    expect(handled).toBe(true);
    expect(open).toHaveBeenCalledWith("Plan|the plan", expect.anything());
    expect(dom.textContent).toBe("the plan");
  });

  it("opens a selected link with Mod-Enter", () => {
    const open = vi.fn();
    const view = viewOf("See [[Plan]]", handlers({ open }));
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, linkPos(view))));
    expect(press(view, "Enter", { ctrlKey: true })).toBe(true);
    expect(open).toHaveBeenCalledWith("Plan", expect.anything());
  });

  it("marks an unresolved link, and looks again when told", () => {
    let known = new Set(["Plan"]);
    const view = viewOf("[[Plan]] [[Nowhere]]", handlers({ resolves: (i) => known.has(i) }));
    const unresolved = () =>
      [...view.dom.querySelectorAll(".mv-wikilink")].map((el) =>
        el.classList.contains("mv-wikilink--unresolved"),
      );
    expect(unresolved()).toEqual([false, true]);
    known = new Set(["Nowhere"]);
    refreshLinks(view);
    expect(unresolved()).toEqual([true, false]);
  });

  it("keeps the marks of links beside the typing, and marks new ones", () => {
    const view = viewOf("[[Nowhere]][[Else]] x", handlers({ resolves: (i) => i === "Plan" }));
    const marked = () => view.dom.querySelectorAll(".mv-wikilink--unresolved").length;
    expect(marked()).toBe(2);
    // Typing right between the two links, and right after the second.
    view.dispatch(view.state.tr.insertText("a", 2));
    view.dispatch(view.state.tr.insertText("b", 4));
    expect(marked()).toBe(2);
    caretAtEnd(view);
    type(view, " [[Plan]] [[Gone]]");
    expect(marked()).toBe(3);
  });

  it("scrolls to a heading by its text, and says when there is none", () => {
    const view = viewOf("intro\n\n## Goals\n\ntext");
    expect(scrollToHeading(view, "goals")).toBe(true);
    expect(view.state.selection.$from.parent.type).toBe(schema.nodes.heading);
    expect(scrollToHeading(view, "Missing")).toBe(false);
  });
});

describe("editing a link", () => {
  it("turns a selected link into its text on Enter, and back when the caret leaves", () => {
    const view = viewOf("See [[Plan]] now", handlers());
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, linkPos(view))));
    expect(press(view, "Enter")).toBe(true);
    expect(linkPos(view)).toBe(-1);
    expect(view.state.doc.textContent).toBe("See [[Plan]] now");
    // The caret sits before the closing brackets, ready to change the name.
    type(view, " B");
    expect(view.state.doc.textContent).toBe("See [[Plan B]] now");
    caretAtEnd(view);
    expect(linkPos(view)).toBeGreaterThan(0);
    expect(docToMarkdown(view.state.doc)).toBe("See [[Plan B]] now");
  });

  it("leaves edited text that is no longer a link as text", () => {
    const view = viewOf("See [[Plan]] now", handlers());
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, linkPos(view))));
    press(view, "Enter");
    const { from } = view.state.selection;
    view.dispatch(view.state.tr.delete(from, from + 2));
    caretAtEnd(view);
    expect(linkPos(view)).toBe(-1);
  });
});

describe("saving a link being edited", () => {
  /** An editor as a note's page makes it, with every doc it hands to save. */
  function savedEditor(md: string) {
    const host = document.createElement("div");
    document.body.append(host);
    const saved: string[] = [];
    const editor = createEditor({
      container: host,
      initialDoc: markdownToDoc(md),
      onChange: (doc) => saved.push(docToMarkdown(doc)),
      onSaveShortcut: () => true,
      links: handlers(),
    });
    let view: EditorView | undefined;
    editor.run((_state, _dispatch, v) => {
      view = v;
      return true;
    });
    if (!view) throw new Error("no view");
    views.push(view);
    return { view, last: () => saved.at(-1) };
  }

  function editFirstLink(view: EditorView) {
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, linkPos(view))));
    press(view, "Enter");
  }

  it("saves the link, not escaped brackets, while the caret is still inside it", () => {
    const { view, last } = savedEditor("See [[Launch plan]] now");
    editFirstLink(view);
    type(view, "s");
    expect(linkPos(view)).toBe(-1);
    expect(last()).toBe("See [[Launch plans]] now");
  });

  it("saves the link when the caret leaves it", () => {
    const { view, last } = savedEditor("See [[Launch plan]] now");
    editFirstLink(view);
    type(view, "s");
    caretAtEnd(view);
    expect(linkPos(view)).toBeGreaterThan(0);
    expect(last()).toBe("See [[Launch plans]] now");
  });

  it("saves the link when the editor loses focus", () => {
    const { view, last } = savedEditor("See [[Launch plan]] now");
    editFirstLink(view);
    type(view, "s");
    view.dom.dispatchEvent(new FocusEvent("blur"));
    expect(linkPos(view)).toBeGreaterThan(0);
    expect(last()).toBe("See [[Launch plans]] now");
  });

  it("saves edited text that is no longer a link as text", () => {
    const { view, last } = savedEditor("See [[Plan]] now");
    editFirstLink(view);
    const { from } = view.state.selection;
    view.dispatch(view.state.tr.delete(from, from + 2));
    expect(last()).toBe("See \\[\\[Plan now");
  });
});

describe("editing a link by touch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const touch = (el: Element, type: string) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    return event;
  };

  it("turns a link into its text on a long press, and the lift opens nothing", () => {
    vi.useFakeTimers();
    const open = vi.fn();
    const view = viewOf("See [[Plan]] now", handlers({ open }));
    const link = view.nodeDOM(linkPos(view)) as HTMLElement;
    touch(link, "touchstart");
    vi.advanceTimersByTime(600);
    expect(linkPos(view)).toBe(-1);
    expect(view.state.doc.textContent).toBe("See [[Plan]] now");
    const end = touch(view.dom, "touchend");
    // A cancelled lift sends no click, so the link is not opened as well.
    expect(end.defaultPrevented).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it("leaves a tap, and a press that moves, to the click", () => {
    vi.useFakeTimers();
    const view = viewOf("See [[Plan]] now", handlers());
    let link = view.nodeDOM(linkPos(view)) as HTMLElement;
    touch(link, "touchstart");
    vi.advanceTimersByTime(100);
    expect(touch(link, "touchend").defaultPrevented).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(linkPos(view)).toBeGreaterThan(0);
    link = view.nodeDOM(linkPos(view)) as HTMLElement;
    touch(link, "touchstart");
    touch(link, "touchmove");
    vi.advanceTimersByTime(1000);
    expect(linkPos(view)).toBeGreaterThan(0);
  });
});

describe("relinkDoc", () => {
  const rename = (inner: string) => (inner.startsWith("Plan") ? `Go${inner.slice(4)}` : null);

  /** The position just inside the first table cell whose text is `text`. */
  const cellAt = (doc: Node, text: string) => {
    let found = -1;
    doc.descendants((node, pos) => {
      const cell = /cell/.test(node.type.spec.tableRole ?? "");
      if (found < 0 && cell && node.textContent === text) found = pos + 1;
      return found < 0;
    });
    return found;
  };

  // A rename while the note is open saves what the same rename writes into
  // the note's text while it is closed, and leaves the caret where it was.
  it.each([
    [
      "links and embeds, not code",
      "[[Plan|p]] and [[Other]] ![[Plan|p]]\n\n```\n![[Plan|p]]\n```",
      "[[Go|p]] and [[Other]] ![[Go|p]]\n\n```\n![[Plan|p]]\n```",
      null,
    ],
    [
      "a table row wider than its header",
      "| h |\n| - |\n| ![[Plan]] | important |",
      "| h |\n| - |\n| ![[Go]] | important |",
      "important",
    ],
    [
      "a table with an unescaped pipe in a link",
      "| a | b |\n| - | - |\n| ![[Plan]] | [[Plan|alias]] |",
      "| a | b |\n| - | - |\n| ![[Go]] | [[Plan|alias]] |",
      null,
    ],
    [
      "a table in a quote, its layout kept",
      "> | a  | b |\n> |----|---|\n> | [[Plan\\|p]] | 1 |",
      "> | a  | b |\n> |----|---|\n> | [[Go\\|p]] | 1 |",
      "1",
    ],
    [
      "a table using a reference defined below it",
      "| a | b |\n| - | - |\n| [ref] | [[Plan]] |\n\n[ref]: https://example.com\n",
      "| a | b |\n| - | - |\n| [ref] | [[Go]] |\n\n[ref]: https://example.com\n",
      "a",
    ],
  ])("saves what a rename in the closed note writes: %s", (_label, md, want, caretIn) => {
    expect(relinkText(md, rename)).toBe(want);
    const { doc, map } = loadMarkdown(md);
    const view = viewOf(doc);
    if (caretIn !== null) {
      const at = cellAt(view.state.doc, caretIn);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at)));
    }
    const tr = relinkDoc(view.state, rename);
    if (!tr) throw new Error("nothing relinked");
    view.dispatch(tr);
    expect(spliceMarkdown(view.state.doc, map).markdown).toBe(want);
    if (caretIn !== null) expect(view.state.selection.from).toBe(cellAt(view.state.doc, caretIn));
    expect(relinkDoc(view.state, () => null)).toBeNull();
  });
});
