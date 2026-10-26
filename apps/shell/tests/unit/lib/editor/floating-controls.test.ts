/**
 * The editor's floating controls, in place of a toolbar: the "/" menu that
 * turns a line into a block, and the bar over a text selection.
 */

import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it } from "vitest";
import { schema } from "@/lib/editor/schema";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { filterSlashItems, slashMatch } from "@/lib/editor/slash-menu";
import { editorPlugins, SLASH_ITEMS } from "@/lib/editor/view";

/** A state whose cursor sits at the end of the first textblock. */
function stateWith(markdown: string): EditorState {
  const doc = markdownToDoc(markdown);
  const state = EditorState.create({ doc, schema });
  let end = 1;
  doc.descendants((node, pos) => {
    if (node.isTextblock && end === 1) end = pos + 1 + node.content.size;
  });
  return state.apply(state.tr.setSelection(TextSelection.create(doc, end)));
}

describe("slashMatch", () => {
  it("opens on a slash at the start of a line", () => {
    expect(slashMatch(stateWith("/"))?.query).toBe("");
  });

  it("opens on a slash after a space, and carries what follows it", () => {
    const m = slashMatch(stateWith("plan /head"));
    expect(m?.query).toBe("head");
    expect(m?.to).toBe((m?.from ?? 0) + "/head".length);
  });

  it("leaves a slash inside a word alone, like a path or a date", () => {
    expect(slashMatch(stateWith("and/or"))).toBeNull();
    expect(slashMatch(stateWith("26/10"))).toBeNull();
  });

  it("is ordinary text in a code block", () => {
    expect(slashMatch(stateWith("```\n/usr\n```"))).toBeNull();
  });
});

describe("filterSlashItems", () => {
  it("lists labels that start with the query first", () => {
    const labels = filterSlashItems(SLASH_ITEMS, "head").map((i) => i.label);
    expect(labels.slice(0, 3)).toEqual(["Heading 1", "Heading 2", "Heading 3"]);
  });

  it("finds an item by its other words", () => {
    expect(filterSlashItems(SLASH_ITEMS, "todo").map((i) => i.label)).toEqual(["To-do list"]);
  });

  it("offers everything for a bare slash", () => {
    expect(filterSlashItems(SLASH_ITEMS, "")).toHaveLength(SLASH_ITEMS.length);
  });
});

describe("in the editor", () => {
  let view: EditorView | null = null;
  let host: HTMLElement | null = null;

  afterEach(() => {
    view?.destroy();
    host?.remove();
    view = null;
    host = null;
  });

  function mount(markdown: string): EditorView {
    host = document.createElement("div");
    document.body.append(host);
    view = new EditorView(host, {
      state: EditorState.create({
        doc: markdownToDoc(markdown),
        schema,
        plugins: editorPlugins(() => true),
      }),
    });
    view.focus();
    return view;
  }

  function type(v: EditorView, text: string) {
    v.dispatch(v.state.tr.insertText(text));
  }

  function key(v: EditorView, name: string) {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
    v.someProp("handleKeyDown", (f) => f(v, event));
  }

  it("turns the line into the chosen block and removes the typed slash", () => {
    const v = mount("Intro.\n\n");
    v.dispatch(v.state.tr.setSelection(TextSelection.atEnd(v.state.doc)));
    v.dispatch(v.state.tr.split(v.state.selection.from));
    type(v, "/head");
    const menu = host?.querySelector(".pm-slash-menu") as HTMLElement;
    expect(menu.hidden).toBe(false);
    expect(menu.querySelectorAll('[role="option"]').length).toBe(3);
    key(v, "ArrowDown");
    key(v, "Enter");
    type(v, "Plan");
    expect(docToMarkdown(v.state.doc)).toBe("Intro.\n\n## Plan");
    expect(menu.hidden).toBe(true);
  });

  it("points the editor at the highlighted option for a screen reader", () => {
    const v = mount("");
    type(v, "/");
    expect(v.dom.getAttribute("aria-activedescendant")).toBe("pm-slash-menu-text");
    key(v, "ArrowDown");
    expect(v.dom.getAttribute("aria-activedescendant")).toBe("pm-slash-menu-h1");
  });

  it("closes on Escape and stays closed for that slash", () => {
    const v = mount("");
    type(v, "/ta");
    key(v, "Escape");
    type(v, "b");
    expect((host?.querySelector(".pm-slash-menu") as HTMLElement).hidden).toBe(true);
    expect(docToMarkdown(v.state.doc)).toBe("/tab");
  });

  it("makes a to-do list", () => {
    const v = mount("");
    type(v, "/todo");
    key(v, "Enter");
    type(v, "Write the invite email");
    expect(docToMarkdown(v.state.doc)).toBe("- [ ] Write the invite email");
  });

  it("keeps the bullet marker typed, so the note saves as written", () => {
    const v = mount("");
    type(v, "+");
    const at = v.state.selection.from;
    v.someProp("handleTextInput", (f) => f(v, at, at, " ", () => v.state.tr.insertText(" ")));
    type(v, "item");
    expect(docToMarkdown(v.state.doc)).toBe("+ item");
  });

  it("shows the formatting bar over selected text and bolds it", () => {
    const v = mount("Ship on Tuesday.");
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 9, 16)));
    const bar = host?.querySelector('.pm-bubble[aria-label="Formatting"]') as HTMLElement;
    expect(bar.hidden).toBe(false);
    (bar.querySelector('[aria-label="Bold"]') as HTMLButtonElement).click();
    expect(docToMarkdown(v.state.doc)).toBe("Ship on **Tuesday**.");
    expect(bar.querySelector('[aria-label="Bold"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("hides the formatting bar when nothing is selected", () => {
    const v = mount("Ship on Tuesday.");
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 3)));
    expect((host?.querySelector('.pm-bubble[aria-label="Formatting"]') as HTMLElement).hidden).toBe(
      true,
    );
  });

  it("links the selection from the bar's own field, and refuses an unsafe link", () => {
    const v = mount("See the docs.");
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 9, 13)));
    const bar = host?.querySelector('.pm-bubble[aria-label="Formatting"]') as HTMLElement;
    (bar.querySelector('[aria-label="Link"]') as HTMLButtonElement).click();
    const input = bar.querySelector('input[aria-label="Link address"]') as HTMLInputElement;
    input.value = "javascript:alert(1)";
    input.form?.requestSubmit();
    expect(docToMarkdown(v.state.doc)).toBe("See the docs.");

    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 9, 13)));
    (bar.querySelector('[aria-label="Link"]') as HTMLButtonElement).click();
    input.value = "https://example.com/docs";
    input.form?.requestSubmit();
    expect(docToMarkdown(v.state.doc)).toBe("See the [docs](https://example.com/docs).");
  });

  it("shows the table controls while the cursor is in a table", () => {
    const v = mount("| a | b |\n| --- | --- |\n| 1 | 2 |");
    v.dispatch(v.state.tr.setSelection(TextSelection.create(v.state.doc, 4)));
    const bar = host?.querySelector('[data-testid="table-controls"]') as HTMLElement;
    expect(bar.hidden).toBe(false);
    (bar.querySelector('[aria-label="Add row below"]') as HTMLButtonElement).click();
    expect(docToMarkdown(v.state.doc).split("\n")).toHaveLength(4);
  });
});
