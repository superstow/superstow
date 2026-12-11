/**
 * Editable GFM tables: what a save writes after a table is edited, and that an
 * untouched one is still written back exactly as it was read.
 */

import { GapCursor } from "prosemirror-gapcursor";
import { DOMParser as PMDOMParser, type ResolvedPos } from "prosemirror-model";
import { type Command, EditorState, TextSelection } from "prosemirror-state";
import { addColumnAfter, addRowAfter, deleteColumn, deleteRow } from "prosemirror-tables";
import { EditorView } from "prosemirror-view";
import { beforeAll, describe, expect, it } from "vitest";
import { schema } from "@/lib/editor/schema";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import {
  cellBelow,
  editorPlugins,
  insertRule,
  insertTable,
  nextCellOrRow,
  normaliseTables,
} from "@/lib/editor/view";

/** The position just inside the first cell whose text is `text`. */
function cellPos(state: EditorState, text: string): number {
  let found = -1;
  state.doc.descendants((node, pos) => {
    if (found >= 0) return false;
    if (
      (node.type.name === "table_cell" || node.type.name === "table_header") &&
      node.textContent === text
    ) {
      found = pos + 1;
      return false;
    }
    return true;
  });
  if (found < 0) throw new Error(`no cell "${text}"`);
  return found;
}

function stateFor(markdown: string, cursorIn: string): EditorState {
  const state = EditorState.create({ doc: markdownToDoc(markdown) });
  const pos = cellPos(state, cursorIn);
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
}

/** Run a prosemirror command and return the resulting markdown. */
function markdownAfter(
  state: EditorState,
  command: (s: EditorState, d: (tr: import("prosemirror-state").Transaction) => void) => boolean,
): string {
  let next = state;
  expect(command(state, (tr) => (next = state.apply(tr)))).toBe(true);
  return docToMarkdown(next.doc);
}

describe("editable tables", () => {
  it.each([
    ["padding and all", "| Name   |  Size |\n|:-------|------:|\n| a      |     1 |"],
    ["a row wider than its header", "| h |\n| - |\n| ![[Plan]] | important |"],
  ])("writes an untouched table back byte for byte: %s", (_label, md) => {
    expect(docToMarkdown(markdownToDoc(md))).toBe(md);
  });

  // Typing in one cell rewrites the whole table from its cells: every other
  // cell's text survives, cells past the header's width too.
  it.each([
    [
      "keeping alignment",
      "| Name | Size |\n|:-----|-----:|\n| a    |    1 |",
      ["a", "bc"],
      "| Name | Size |\n| :--- | ---: |\n| abc | 1 |",
    ],
    [
      "keeping inline formatting",
      "| a | b |\n| - | - |\n| **x** | `y` |",
      ["b", "!"],
      "| a | b! |\n| --- | --- |\n| **x** | `y` |",
    ],
    [
      "keeping cells past the header, widening it",
      "| h |\n| - |\n| x | important |\n| y |",
      ["x", "!"],
      "| h |  |\n| --- | --- |\n| x! | important |\n| y |  |",
    ],
    [
      "not widening for blank cells closing a row",
      "| a | b |\n| - | - |\n| 1 | 2 ||\n| 3 | 4 | |",
      ["1", "!"],
      "| a | b |\n| --- | --- |\n| 1! | 2 |\n| 3 | 4 |",
    ],
    [
      "keeping both halves of a link split by an unescaped pipe",
      "| a | b |\n| - | - |\n| x | [[Plan|alias]] |",
      ["x", "!"],
      "| a | b |  |\n| --- | --- | --- |\n| x! | \\[\\[Plan | alias\\]\\] |",
    ],
  ] as const)("writes an edited table from its cells, %s", (_label, src, [cell, typed], want) => {
    const state = stateFor(src, cell);
    const md = docToMarkdown(state.apply(state.tr.insertText(typed, cellPos(state, cell) + 1)).doc);
    expect(md).toBe(want);
  });

  it("escapes a pipe typed into a cell, so it stays one cell", () => {
    const state = stateFor("| a | b |\n| - | - |\n| 1 | 2 |", "1");
    const md = docToMarkdown(state.apply(state.tr.insertText(" | 3", cellPos(state, "1") + 1)).doc);
    expect(md).toBe("| a | b |\n| --- | --- |\n| 1 \\| 3 | 2 |");
    // and reads back as the same two columns
    expect(markdownToDoc(md).firstChild?.child(1).childCount).toBe(2);
  });

  it("round-trips an escaped pipe once the table is edited", () => {
    const state = stateFor("| a | b |\n| - | - |\n| x \\| y | 2 |", "2");
    const md = docToMarkdown(state.apply(state.tr.insertText("2", cellPos(state, "2") + 1)).doc);
    expect(md).toBe("| a | b |\n| --- | --- |\n| x \\| y | 22 |");
  });

  it("adds a row and a column", () => {
    const md = "| a | b |\n| - | - |\n| 1 | 2 |";
    expect(markdownAfter(stateFor(md, "1"), addRowAfter)).toBe(
      "| a | b |\n| --- | --- |\n| 1 | 2 |\n|  |  |",
    );
    expect(markdownAfter(stateFor(md, "a"), addColumnAfter)).toBe(
      "| a |  | b |\n| --- | --- | --- |\n| 1 |  | 2 |",
    );
  });

  it("removes a column, and its alignment with it", () => {
    const md = "| a | b |\n| :-: | -: |\n| 1 | 2 |";
    expect(markdownAfter(stateFor(md, "a"), deleteColumn)).toBe("| b |\n| ---: |\n| 2 |");
  });

  it("keeps the container prefix when an edited table sits in a quote or a list", () => {
    for (const [src, want] of [
      ["> | a | b |\n> | - | - |\n> | 1 | 2 |", "> | a | b |\n> | --- | --- |\n> | 19 | 2 |"],
      [
        "- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |",
        "- item\n\n  | a | b |\n  | --- | --- |\n  | 19 | 2 |",
      ],
    ] as const) {
      const state = stateFor(src, "1");
      const md = docToMarkdown(state.apply(state.tr.insertText("9", cellPos(state, "1") + 1)).doc);
      expect(md).toBe(want);
    }
  });
});

describe("table keys and insert", () => {
  it("Enter moves to the cell below, adding a row from the last one", () => {
    const md = "| a | b |\n| - | - |\n| 1 | 2 |";
    let state = stateFor(md, "b");
    expect(cellBelow(state, (tr) => (state = state.apply(tr)))).toBe(true);
    expect(state.selection.$from.parent.textContent).toBe("2");
    expect(cellBelow(state, (tr) => (state = state.apply(tr)))).toBe(true);
    state = state.apply(state.tr.insertText("x"));
    expect(docToMarkdown(state.doc)).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |\n|  | x |");
  });

  it("Tab from the last cell starts a new row in its first column", () => {
    let state = stateFor("| a | b |\n| - | - |\n| 1 | 2 |", "2");
    expect(nextCellOrRow(state, (tr) => (state = state.apply(tr)))).toBe(true);
    state = state.apply(state.tr.insertText("x"));
    expect(docToMarkdown(state.doc)).toBe("| a | b |\n| --- | --- |\n| 1 | 2 |\n| x |  |");
  });

  it("leaves Enter and Tab alone outside a table", () => {
    const state = EditorState.create({ doc: markdownToDoc("text") });
    expect(cellBelow(state, () => {})).toBe(false);
    expect(nextCellOrRow(state, () => {})).toBe(false);
  });

  it("inserts a table with the cursor in its first header cell", () => {
    let state = EditorState.create({ doc: markdownToDoc("Before") });
    state = state.apply(state.tr.setSelection(TextSelection.atEnd(state.doc)));
    expect(insertTable(state, (tr) => (state = state.apply(tr)))).toBe(true);
    expect(state.selection.$from.parent.type.name).toBe("table_header");
    state = state.apply(state.tr.insertText("Name"));
    expect(docToMarkdown(state.doc)).toBe(
      "Before\n\n| Name |  |  |\n| --- | --- | --- |\n|  |  |  |",
    );
    // and not inside another table
    expect(insertTable(state, () => {})).toBe(false);
  });
});

describe("column alignment", () => {
  it("gives a new row's cells their column's alignment", () => {
    const doc = markdownToDoc("| a | b |\n| :-: | -: |\n| 1 | 2 |");
    let state = EditorState.create({ doc, plugins: [normaliseTables] });
    state = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, cellPos(state, "2"))),
    );
    expect(nextCellOrRow(state, (tr) => (state = state.apply(tr)))).toBe(true);
    const lastRow = state.doc.firstChild?.lastChild;
    expect([0, 1].map((i) => lastRow?.child(i).attrs.align)).toEqual(["center", "right"]);
  });
});

describe("tables in a live editor", () => {
  // jsdom has no ClipboardEvent; the view only needs one to construct.
  beforeAll(() => {
    globalThis.ClipboardEvent ??= class extends Event {
      clipboardData = null;
    } as unknown as typeof ClipboardEvent;
  });

  /** A mounted editor on `markdown`, cursor at the end of the cell `cursorIn`. */
  function mount(markdown: string, cursorIn: string) {
    const container = document.createElement("div");
    document.body.append(container);
    const state = EditorState.create({
      doc: markdownToDoc(markdown),
      plugins: editorPlugins(() => true),
    });
    const view = new EditorView(container, { state });
    const pos = cellPos(view.state, cursorIn) + cursorIn.length;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
    return {
      view,
      run: (command: Command) => command(view.state, view.dispatch),
      markdown: () => docToMarkdown(view.state.doc),
      done: () => {
        view.destroy();
        container.remove();
      },
    };
  }

  const TABLE = "| a | b |\n| - | - |\n| 1x | 2 |";

  it("pastes several lines into a cell as one line, keeping the table whole", () => {
    const ed = mount(TABLE, "1x");
    ed.view.pasteText("line one\nline two");
    expect(ed.markdown()).toBe("| a | b |\n| --- | --- |\n| 1xline one line two | 2 |");
    ed.view.pasteHTML("<h1>Title</h1><ul><li>item</li></ul>");
    expect(ed.markdown()).toBe("| a | b |\n| --- | --- |\n| 1xline one line twoTitle item | 2 |");
    ed.done();
  });

  it("does not insert a horizontal rule inside a table", () => {
    const ed = mount(TABLE, "1x");
    expect(ed.run(insertRule)).toBe(false);
    expect(ed.view.state.doc.childCount).toBe(1);
    expect(docToMarkdown(ed.view.state.doc)).toBe(TABLE);
    ed.done();
  });

  it("keeps Shift-Tab in the first cell from lifting the list item around the table", () => {
    const md = "- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |\n- next";
    const ed = mount(md, "a");
    const before = ed.view.state.doc;
    const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true });
    const handled = ed.view.someProp("handleKeyDown", (f) => f(ed.view, event));
    expect(handled).toBe(true);
    expect(ed.view.state.doc.eq(before)).toBe(true);
    ed.done();
  });

  it("makes the next row the header when the header row is deleted", () => {
    const ed = mount("| a | b |\n| -: | - |\n| 1 | 2 |\n| 3 | 4 |", "a");
    ed.run(deleteRow);
    const first = ed.view.state.doc.firstChild?.firstChild;
    expect(first?.firstChild?.type.name).toBe("table_header");
    // The column keeps its alignment: it belongs to the column, not the row.
    expect(ed.markdown()).toBe("| 1 | 2 |\n| ---: | --- |\n| 3 | 4 |");
    ed.done();
  });
});

describe("merged cells from a paste", () => {
  it("saves a cell spanning rows in the column it is shown in", () => {
    const host = document.createElement("div");
    host.innerHTML =
      "<table><tr><th>A</th><th>B</th></tr><tr><td rowspan=2>R</td><td>C</td></tr><tr><td>D</td></tr></table>";
    const doc = PMDOMParser.fromSchema(schema).parse(host);
    expect(docToMarkdown(doc)).toBe("| A | B |\n| --- | --- |\n| R | C |\n|  | D |");
  });
});

/** The check the gap cursor plugin itself makes; it is not in the typings. */
const gapAllowed = (pos: ResolvedPos) =>
  (GapCursor as unknown as { valid($pos: ResolvedPos): boolean }).valid(pos);

describe("gap cursor around tables", () => {
  it("can sit after a table that ends the note, but never between cells or rows", () => {
    const doc = markdownToDoc("| a | b |\n| - | - |\n| 1 | 2 |");
    expect(gapAllowed(doc.resolve(doc.content.size))).toBe(true);
    const inside: number[] = [];
    doc.descendants((node, pos) => {
      if (node.type.name === "table_row") inside.push(pos + 1, pos + node.nodeSize - 1);
      if (node.type.name === "table") inside.push(pos + 1, pos + node.nodeSize - 1);
    });
    for (const pos of inside) expect(gapAllowed(doc.resolve(pos))).toBe(false);
  });
});
