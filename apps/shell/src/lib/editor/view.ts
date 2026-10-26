import { baseKeymap, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { gapCursor } from "prosemirror-gapcursor";
import { history, redo, undo } from "prosemirror-history";
import {
  ellipsis,
  emDash,
  inputRules,
  smartQuotes,
  textblockTypeInputRule,
  wrappingInputRule,
} from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { Fragment, type MarkType, type Node, type NodeType, Slice } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import {
  type Command,
  EditorState,
  Plugin,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  deleteColumn,
  deleteRow,
  deleteTable,
  goToNextCell,
  isInTable,
  selectionCell,
  TableMap,
  tableEditing,
} from "prosemirror-tables";
import { EditorView } from "prosemirror-view";
import { blocksPlugin } from "./blocks";
import { safeUrl } from "./safe-url";
import { schema } from "./schema";

/**
 * Toggle a task-list checkbox when its box is clicked. The checkbox span is
 * contenteditable=false, so the click lands on the list_item node; we flip the
 * `checked` attr and swallow the event (preventing a caret placement).
 */
const taskToggle = new Plugin({
  props: {
    handleClickOn(view, _pos, node, nodePos, event) {
      if (node.type !== schema.nodes.list_item || node.attrs.checked === null) return false;
      if (!(event.target as HTMLElement).closest(".mv-task-box")) return false;
      view.dispatch(view.state.tr.setNodeAttribute(nodePos, "checked", !node.attrs.checked));
      return true;
    },
  },
});

/** A toggleable inline mark the toolbar exposes. Maps 1:1 to a schema mark. */
export type MarkName = "strong" | "em" | "code" | "link";
/** What the toolbar can do to the table the cursor is in. */
export type TableAction =
  | "rowAbove"
  | "rowBelow"
  | "columnLeft"
  | "columnRight"
  | "deleteRow"
  | "deleteColumn"
  | "deleteTable";

const TABLE_COMMANDS: Record<TableAction, Command> = {
  rowAbove: addRowBefore,
  rowBelow: addRowAfter,
  columnLeft: addColumnBefore,
  columnRight: addColumnAfter,
  deleteRow,
  deleteColumn,
  deleteTable,
};

/**
 * Move to the next row, in the same column or the first, adding a row when the
 * cursor is on the last one.
 */
function toRowBelow(column: "same" | "first"): Command {
  return (state, dispatch) => {
    if (!isInTable(state)) return false;
    if (!dispatch) return true;
    const $cell = selectionCell(state);
    const tableStart = $cell.start(-1);
    const map = TableMap.get($cell.node(-1));
    const rect = map.findCell($cell.pos - tableStart);
    let tr = state.tr;
    if (rect.bottom >= map.height) {
      addRowAfter(state, (added) => {
        tr = added;
      });
    }
    const table = tr.doc.nodeAt(tableStart - 1);
    if (!table) return false;
    const col = column === "same" ? rect.left : 0;
    const cell = tableStart + TableMap.get(table).positionAt(rect.bottom, col, table);
    dispatch(tr.setSelection(TextSelection.create(tr.doc, cell + 1)).scrollIntoView());
    return true;
  };
}

/** Enter: the cell below. It would otherwise split the cell, and a markdown
 *  cell is one line. */
export const cellBelow = toRowBelow("same");

/** Tab: the next cell, and a new row after the last one, as spreadsheets do. */
export const nextCellOrRow: Command = (state, dispatch) =>
  goToNextCell(1)(state, dispatch) || toRowBelow("first")(state, dispatch);

/** A new table, cursor in its first cell: a header row and one body row. */
export const insertTable: Command = (state, dispatch) => {
  if (isInTable(state)) return false;
  if (!dispatch) return true;
  const { table, table_row, table_header, table_cell } = schema.nodes;
  const row = (cell: typeof table_cell) =>
    table_row.create(null, [cell.create(), cell.create(), cell.create()]);
  const node = table.create(null, [row(table_header), row(table_cell)]);
  const tr = state.tr.replaceSelectionWith(node);
  let at = -1;
  tr.doc.descendants((n, pos) => {
    if (n === node) at = pos;
    return at < 0;
  });
  // table > row > cell: the first cell's content starts three positions in.
  if (at >= 0) tr.setSelection(TextSelection.create(tr.doc, at + 3));
  dispatch(tr.scrollIntoView());
  return true;
};

/**
 * Keep a table shaped the way markdown can save it: the first row is the
 * header and no other row is, and every cell is aligned like its column's
 * header. The table module keeps both per cell, so without this a new row
 * would show unaligned until a reload, and a table whose header row was
 * deleted (or a pasted one without one) would show plain cells that the save
 * then writes as a header.
 */
export const normaliseTables = new Plugin({
  appendTransaction(transactions, _old, state) {
    if (!transactions.some((tr) => tr.docChanged)) return null;
    const { table_header, table_cell } = schema.nodes;
    let tr: Transaction | null = null;
    state.doc.descendants((node, pos) => {
      if (node.type !== schema.nodes.table) return !node.isTextblock;
      const map = TableMap.get(node);
      const seen = new Set<number>();
      for (const at of map.map) {
        if (seen.has(at)) continue;
        seen.add(at);
        const cell = node.nodeAt(at);
        if (!cell) continue;
        const rect = map.findCell(at);
        const type = rect.top === 0 ? table_header : table_cell;
        const align = node.nodeAt(map.map[rect.left] ?? 0)?.attrs.align ?? null;
        if (cell.type !== type || cell.attrs.align !== align) {
          tr ??= state.tr;
          tr.setNodeMarkup(pos + 1 + at, type, { ...cell.attrs, align });
        }
      }
      return false;
    });
    return tr;
  },
});

/** Whether a slice holds any part of a table (pasted cells, rows or tables). */
function holdsTable(slice: Slice): boolean {
  let found = false;
  slice.content.descendants((node) => {
    if (found) return false;
    found = node.type.spec.tableRole !== undefined;
    return !found;
  });
  return found;
}

/**
 * Paste into a cell as one line. A markdown cell holds only inline content, so
 * pasted paragraphs, headings or list items are joined with spaces; pasted as
 * blocks they would split the cell, its row and the table. Pasted cells are
 * left to the table module, which fills the cells they land on.
 */
export const pasteIntoCell = new Plugin({
  props: {
    transformPasted(slice, view) {
      if (!isInTable(view.state) || holdsTable(slice)) return slice;
      const inline: Node[] = [];
      slice.content.descendants((node) => {
        if (!node.isTextblock) return true;
        if (inline.length > 0 && node.childCount > 0) inline.push(schema.text(" "));
        node.forEach((child) => {
          inline.push(child.type === schema.nodes.hard_break ? schema.text(" ") : child);
        });
        return false;
      });
      return new Slice(Fragment.from(inline), 0, 0);
    },
  },
});

/** A block type the toolbar can set the current textblock to. */
export type BlockName = "paragraph" | "heading1" | "heading2" | "heading3" | "code_block";

/**
 * A plain, serialisable read-out of the editor's current selection — the
 * bridge from ProseMirror (imperative, client-only) into Solid (reactive).
 * Deliberately holds no PM objects so it diffs cheaply and never leaks the
 * view into the component layer. Recomputed on every transaction.
 */
export type EditorStateSnapshot = {
  marks: { strong: boolean; em: boolean; code: boolean; link: boolean };
  block: BlockName | "other";
  list: "bullet" | "ordered" | null;
  blockquote: boolean;
  /** The cursor is in a table, so the table controls apply. */
  table: boolean;
  can: { undo: boolean; redo: boolean };
};

type CreateEditorOptions = {
  container: HTMLElement;
  initialDoc: Node;
  onChange: (doc: Node) => void;
  onSaveShortcut: () => boolean;
  /** Fires on every transaction (incl. caret-only moves) so a toolbar can
   *  reflect the live selection. Optional — omit for a read-only mount. */
  onStateChange?: (snapshot: EditorStateSnapshot) => void;
  readOnly?: boolean;
};

export type EditorHandle = {
  destroy(): void;
  setEditable(editable: boolean): void;
  replaceDoc(doc: Node): void;
  focus(): void;
  isFocused(): boolean;
  /* ── Formatting commands (dispatch then refocus the surface) ── */
  toggleMark(name: Exclude<MarkName, "link">): void;
  setBlock(name: BlockName): void;
  toggleList(kind: "bullet" | "ordered"): void;
  toggleBlockquote(): void;
  insertHorizontalRule(): void;
  insertTable(): void;
  table(action: TableAction): void;
  setLink(href: string | null): void;
  undo(): void;
  redo(): void;
};

/** Standard PM idiom: is `type` active across (or stored for) the selection. */
function markActive(state: EditorState, type: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) return !!type.isInSet(state.storedMarks ?? $from.marks());
  return state.doc.rangeHasMark(from, to, type);
}

/** True when the selection sits entirely in a single textblock of `nodeType`
 *  (matching `attrs` if given). Used for block-toggle active state. */
function blockActive(state: EditorState, nodeType: NodeType, attrs?: Record<string, unknown>) {
  const { $from, to } = state.selection;
  if (to > $from.end()) return false;
  const node = $from.parent;
  if (node.type !== nodeType) return false;
  if (attrs) for (const k in attrs) if (node.attrs[k] !== attrs[k]) return false;
  return true;
}

/** Derive the plain selection snapshot the toolbar renders from. Exported for
 *  unit tests; the editor calls it internally on every transaction. */
export function readEditorState(state: EditorState): EditorStateSnapshot {
  const { $from } = state.selection;
  const parent = $from.parent;

  let block: EditorStateSnapshot["block"] = "other";
  if (parent.type === schema.nodes.paragraph) block = "paragraph";
  else if (parent.type === schema.nodes.code_block) block = "code_block";
  else if (parent.type === schema.nodes.heading) {
    const level = parent.attrs.level as number;
    if (level >= 1 && level <= 3) block = `heading${level}` as BlockName;
  }

  let list: EditorStateSnapshot["list"] = null;
  let blockquote = false;
  for (let d = $from.depth; d > 0; d--) {
    const t = $from.node(d).type;
    if (t === schema.nodes.bullet_list) list = "bullet";
    else if (t === schema.nodes.ordered_list) list = "ordered";
    else if (t === schema.nodes.blockquote) blockquote = true;
  }

  return {
    marks: {
      strong: markActive(state, schema.marks.strong),
      em: markActive(state, schema.marks.em),
      code: markActive(state, schema.marks.code),
      link: markActive(state, schema.marks.link),
    },
    block,
    list,
    blockquote,
    table: isInTable(state),
    can: { undo: undo(state), redo: redo(state) },
  };
}

/** Markdown-style input rules: `# `→heading, `> `→quote, `- `/`1. `→lists,
 *  ```` ``` ````→code block, plus typographic niceties. Additive — they only
 *  shape the doc model; the saved Markdown still round-trips via the default
 *  serializer. */
function buildInputRules() {
  return inputRules({
    rules: [
      ...smartQuotes,
      ellipsis,
      emDash,
      wrappingInputRule(/^\s*>\s$/, schema.nodes.blockquote),
      wrappingInputRule(
        /^(\d+)\.\s$/,
        schema.nodes.ordered_list,
        (match) => ({ order: Number(match[1]) }),
        (match, node) => node.childCount + (node.attrs.order as number) === Number(match[1]),
      ),
      wrappingInputRule(/^\s*([-+*])\s$/, schema.nodes.bullet_list),
      textblockTypeInputRule(/^```$/, schema.nodes.code_block),
      textblockTypeInputRule(/^(#{1,6})\s$/, schema.nodes.heading, (match) => ({
        level: match[1]?.length ?? 1,
      })),
    ],
  });
}

/** Toggle the selection's block between a heading of `level` and paragraph. */
function setHeading(level: number) {
  return (state: EditorState, dispatch?: EditorView["dispatch"]) => {
    const active = blockActive(state, schema.nodes.heading, { level });
    return active
      ? setBlockType(schema.nodes.paragraph)(state, dispatch)
      : setBlockType(schema.nodes.heading, { level })(state, dispatch);
  };
}

/**
 * Every plugin the note editor runs, in precedence order. Exported so tests can
 * drive a view with exactly the editor's behaviour.
 */
export function editorPlugins(onSaveShortcut: () => boolean): Plugin[] {
  const saveKey = keymap({
    "Mod-s": () => onSaveShortcut(),
  });

  // Marks + list editing. Placed BEFORE baseKeymap so list `Enter`/`Tab` win
  // inside lists; outside a list these commands return false and fall through.
  const editKeymap = keymap({
    "Mod-b": toggleMark(schema.marks.strong),
    "Mod-i": toggleMark(schema.marks.em),
    "Mod-`": toggleMark(schema.marks.code),
    // Heading shortcuts — the keyboard path now that the persistent toolbar is
    // gone (the `# ` input rule also works). Toggles back to paragraph if active.
    "Mod-Alt-1": setHeading(1),
    "Mod-Alt-2": setHeading(2),
    "Mod-Alt-3": setHeading(3),
    Enter: splitListItem(schema.nodes.list_item),
    Tab: sinkListItem(schema.nodes.list_item),
    "Shift-Tab": liftListItem(schema.nodes.list_item),
    "Mod-Shift-8": wrapInList(schema.nodes.bullet_list),
    "Mod-Shift-7": wrapInList(schema.nodes.ordered_list),
  });

  // Ahead of the list keys: a table can sit inside a list item, and there Tab
  // and Enter belong to the table. Outside a table these all return false.
  const tableKeymap = keymap({
    Tab: nextCellOrRow,
    // In the first cell there is no previous one; swallow the key rather than
    // let it fall through and lift an enclosing list item.
    "Shift-Tab": (state, dispatch) => goToNextCell(-1)(state, dispatch) || isInTable(state),
    Enter: cellBelow,
  });

  return [
    buildInputRules(),
    history(),
    keymap({ "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo }),
    saveKey,
    tableKeymap,
    editKeymap,
    taskToggle,
    keymap(baseKeymap),
    tableEditing(),
    normaliseTables,
    pasteIntoCell,
    // Lets the cursor sit before or after a table at the start or end of a
    // note (or a list item), where there is no text to put it in.
    gapCursor(),
    blocksPlugin(),
  ];
}

/** Insert a horizontal rule; not in a table, where a block would split it. */
export const insertRule: Command = (state, dispatch) => {
  if (isInTable(state)) return false;
  dispatch?.(state.tr.replaceSelectionWith(schema.nodes.horizontal_rule.create()).scrollIntoView());
  return true;
};

export function createEditor(opts: CreateEditorOptions): EditorHandle {
  const state = EditorState.create({
    doc: opts.initialDoc,
    schema,
    plugins: editorPlugins(opts.onSaveShortcut),
  });

  const view = new EditorView(opts.container, {
    state,
    editable: () => !opts.readOnly,
    dispatchTransaction(tr: Transaction) {
      const newState = view.state.apply(tr);
      view.updateState(newState);
      // Selection-only transactions don't set docChanged but must still
      // refresh the toolbar — so report state outside the save guard.
      opts.onStateChange?.(readEditorState(newState));
      if (tr.docChanged) opts.onChange(newState.doc);
    },
  });

  // Seed the toolbar with the initial selection before any edit.
  opts.onStateChange?.(readEditorState(view.state));

  function run(command: (s: EditorState, d?: typeof view.dispatch) => boolean) {
    command(view.state, view.dispatch);
    view.focus();
  }

  return {
    destroy() {
      view.destroy();
    },
    setEditable(editable: boolean) {
      view.setProps({ editable: () => editable });
    },
    replaceDoc(doc: Node) {
      const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content);
      view.dispatch(tr.setMeta("addToHistory", false));
    },
    focus() {
      view.focus();
    },
    isFocused() {
      return view.hasFocus();
    },
    toggleMark(name) {
      run(toggleMark(schema.marks[name]));
    },
    setBlock(name) {
      const para = schema.nodes.paragraph;
      if (name === "paragraph") {
        run(setBlockType(para));
        return;
      }
      if (name === "code_block") {
        const active = blockActive(view.state, schema.nodes.code_block);
        run(setBlockType(active ? para : schema.nodes.code_block));
        return;
      }
      const level = Number(name.slice("heading".length));
      const active = blockActive(view.state, schema.nodes.heading, { level });
      run(active ? setBlockType(para) : setBlockType(schema.nodes.heading, { level }));
    },
    toggleList(kind) {
      const inSame = readEditorState(view.state).list === kind;
      if (inSame) {
        run(liftListItem(schema.nodes.list_item));
      } else {
        const listType = kind === "bullet" ? schema.nodes.bullet_list : schema.nodes.ordered_list;
        run(wrapInList(listType));
      }
    },
    toggleBlockquote() {
      if (readEditorState(view.state).blockquote) run(lift);
      else run(wrapIn(schema.nodes.blockquote));
    },
    insertHorizontalRule() {
      run(insertRule);
    },
    insertTable() {
      run(insertTable);
    },
    table(action) {
      run(TABLE_COMMANDS[action]);
    },
    setLink(href) {
      const type = schema.marks.link;
      // Sanitize first: an unsafe scheme (javascript:, data:, …) sanitizes to
      // "" and is treated as a clear rather than applying a dangerous link.
      const safe = href === null ? "" : safeUrl(href);
      if (!safe) {
        const { from, to } = view.state.selection;
        view.dispatch(view.state.tr.removeMark(from, to, type));
      } else {
        toggleMark(type, { href: safe })(view.state, view.dispatch);
      }
      view.focus();
    },
    undo() {
      run(undo);
    },
    redo() {
      run(redo);
    },
  };
}
