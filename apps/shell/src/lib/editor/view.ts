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
import { type BubbleAction, bubblePlugin } from "./bubble";
import { safeUrl } from "./safe-url";
import { schema } from "./schema";
import { type SlashItem, slashMenuPlugin } from "./slash-menu";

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

/** A toggleable inline mark. Maps 1:1 to a schema mark. */
export type MarkName = "strong" | "em" | "code" | "link";
/** What can be done to the table the cursor is in. */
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

/** A block type the current textblock can be set to. */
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

/** What the selection is in: its marks, block, list and quote. The floating
 *  controls and the list and quote toggles read it. Exported for unit tests. */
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
      // Keeps the marker typed, so the note saves the way it was written.
      wrappingInputRule(/^\s*([-+*])\s$/, schema.nodes.bullet_list, (match) => ({
        bullet: match[1] ?? "-",
      })),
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

/** A list made here, not typed: a dash, the most common Markdown bullet. */
const NEW_BULLET = { bullet: "-" } as const;

/** Toggle the selection's block between a code block and paragraph. */
const toggleCodeBlock: Command = (state, dispatch) =>
  blockActive(state, schema.nodes.code_block)
    ? setBlockType(schema.nodes.paragraph)(state, dispatch)
    : setBlockType(schema.nodes.code_block)(state, dispatch);

/** Wrap the selection in a list of `kind`, or lift it out if already in one. */
function toggleList(kind: "bullet" | "ordered"): Command {
  return (state, dispatch) =>
    readEditorState(state).list === kind
      ? liftListItem(schema.nodes.list_item)(state, dispatch)
      : (kind === "bullet"
          ? wrapInList(schema.nodes.bullet_list, NEW_BULLET)
          : wrapInList(schema.nodes.ordered_list))(state, dispatch);
}

/** Wrap the selection in a quote, or lift it out of one. */
const toggleBlockquote: Command = (state, dispatch) =>
  readEditorState(state).blockquote
    ? lift(state, dispatch)
    : wrapIn(schema.nodes.blockquote)(state, dispatch);

/** A bullet list whose item is an unticked task. */
const insertTaskList: Command = (state, dispatch) => {
  const wrap = wrapInList(schema.nodes.bullet_list, NEW_BULLET);
  if (!wrap(state)) return false;
  if (!dispatch) return true;
  return wrap(state, (tr) => {
    const $pos = tr.doc.resolve(tr.mapping.map(state.selection.from));
    for (let d = $pos.depth; d > 0; d--) {
      if ($pos.node(d).type === schema.nodes.list_item) {
        tr.setNodeAttribute($pos.before(d), "checked", false);
        break;
      }
    }
    dispatch(tr);
  });
};

/**
 * Set the link on the selection, or clear it with null. Sanitised first: an
 * unsafe scheme (javascript:, data:, ...) sanitises to "" and clears instead.
 */
function setLink(href: string | null): Command {
  return (state, dispatch) => {
    const type = schema.marks.link;
    const { from, to } = state.selection;
    const safe = href === null ? "" : safeUrl(href);
    const tr = state.tr.removeMark(from, to, type);
    if (safe) tr.addMark(from, to, type.create({ href: safe }));
    dispatch?.(tr);
    return true;
  };
}

/** The link on the selection's start, for editing it. */
function linkHref(state: EditorState): string {
  const mark = schema.marks.link.isInSet(state.selection.$from.marks());
  return typeof mark?.attrs.href === "string" ? mark.attrs.href : "";
}

const heading = (level: 1 | 2 | 3): BubbleAction => ({
  id: `h${level}`,
  label: `Heading ${level}`,
  glyph: `H${level}`,
  active: (state) => blockActive(state, schema.nodes.heading, { level }),
  run: setHeading(level),
});

/** The floating bars: over a selection, and over a table. */
const BUBBLE = {
  marks: [
    {
      id: "bold",
      label: "Bold",
      icon: "i-iconoir-bold",
      active: (s: EditorState) => markActive(s, schema.marks.strong),
      run: toggleMark(schema.marks.strong),
    },
    {
      id: "italic",
      label: "Italic",
      icon: "i-iconoir-italic",
      active: (s: EditorState) => markActive(s, schema.marks.em),
      run: toggleMark(schema.marks.em),
    },
    {
      id: "code",
      label: "Inline code",
      icon: "i-iconoir-code",
      active: (s: EditorState) => markActive(s, schema.marks.code),
      run: toggleMark(schema.marks.code),
    },
  ],
  blocks: [
    heading(1),
    heading(2),
    heading(3),
    {
      id: "bullet",
      label: "Bullet list",
      icon: "i-iconoir-list",
      active: (s: EditorState) => readEditorState(s).list === "bullet",
      run: toggleList("bullet"),
    },
    {
      id: "ordered",
      label: "Numbered list",
      icon: "i-iconoir-numbered-list-left",
      active: (s: EditorState) => readEditorState(s).list === "ordered",
      run: toggleList("ordered"),
    },
    {
      id: "quote",
      label: "Quote",
      icon: "i-iconoir-quote",
      active: (s: EditorState) => readEditorState(s).blockquote,
      run: toggleBlockquote,
    },
  ],
  link: {
    active: (s: EditorState) => markActive(s, schema.marks.link),
    href: linkHref,
    set: setLink,
  },
  table: [
    { id: "row-below", label: "Add row below", glyph: "+row", run: addRowAfter },
    { id: "col-right", label: "Add column right", glyph: "+col", run: addColumnAfter },
    { id: "del-row", label: "Delete row", glyph: "-row", run: deleteRow },
    { id: "del-col", label: "Delete column", glyph: "-col", run: deleteColumn },
    { id: "del-table", label: "Delete table", icon: "i-iconoir-trash", run: deleteTable },
  ],
} satisfies Parameters<typeof bubblePlugin>[0];

/** What "/" offers. */
export const SLASH_ITEMS: ReadonlyArray<SlashItem> = [
  {
    id: "text",
    label: "Text",
    icon: "i-iconoir-text",
    keywords: "paragraph plain",
    run: setBlockType(schema.nodes.paragraph),
  },
  {
    id: "h1",
    label: "Heading 1",
    icon: "i-iconoir-text-size",
    keywords: "title h1",
    run: setBlockType(schema.nodes.heading, { level: 1 }),
  },
  {
    id: "h2",
    label: "Heading 2",
    icon: "i-iconoir-text-size",
    keywords: "subtitle h2",
    run: setBlockType(schema.nodes.heading, { level: 2 }),
  },
  {
    id: "h3",
    label: "Heading 3",
    icon: "i-iconoir-text-size",
    keywords: "h3",
    run: setBlockType(schema.nodes.heading, { level: 3 }),
  },
  {
    id: "bullet",
    label: "Bullet list",
    icon: "i-iconoir-list",
    keywords: "unordered ul",
    run: wrapInList(schema.nodes.bullet_list, NEW_BULLET),
  },
  {
    id: "ordered",
    label: "Numbered list",
    icon: "i-iconoir-numbered-list-left",
    keywords: "ordered ol",
    run: wrapInList(schema.nodes.ordered_list),
  },
  {
    id: "task",
    label: "To-do list",
    icon: "i-iconoir-check-circle",
    keywords: "task checkbox todo",
    run: insertTaskList,
  },
  {
    id: "quote",
    label: "Quote",
    icon: "i-iconoir-quote",
    keywords: "blockquote",
    run: wrapIn(schema.nodes.blockquote),
  },
  {
    id: "code",
    label: "Code block",
    icon: "i-iconoir-code-brackets-square",
    keywords: "pre snippet",
    run: setBlockType(schema.nodes.code_block),
  },
  { id: "table", label: "Table", icon: "i-iconoir-table", keywords: "grid", run: insertTable },
  {
    id: "divider",
    label: "Divider",
    icon: "i-iconoir-minus",
    keywords: "rule hr line",
    run: (state, dispatch) => insertRule(state, dispatch),
  },
];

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
    // Heading shortcuts, beside the "/" menu and the `# ` input rule. Toggles
    // back to paragraph if active.
    "Mod-Alt-1": setHeading(1),
    "Mod-Alt-2": setHeading(2),
    "Mod-Alt-3": setHeading(3),
    Enter: splitListItem(schema.nodes.list_item),
    Tab: sinkListItem(schema.nodes.list_item),
    "Shift-Tab": liftListItem(schema.nodes.list_item),
    "Mod-Shift-8": wrapInList(schema.nodes.bullet_list, NEW_BULLET),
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
    // First, so its Up, Down, Enter, Tab and Escape win while it is open.
    slashMenuPlugin(SLASH_ITEMS),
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
    bubblePlugin(BUBBLE),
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
      if (tr.docChanged) opts.onChange(newState.doc);
    },
  });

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
      if (name === "paragraph") run(setBlockType(schema.nodes.paragraph));
      else if (name === "code_block") run(toggleCodeBlock);
      else run(setHeading(Number(name.slice("heading".length))));
    },
    toggleList(kind) {
      run(toggleList(kind));
    },
    toggleBlockquote() {
      run(toggleBlockquote);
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
      run(setLink(href));
    },
    undo() {
      run(undo);
    },
    redo() {
      run(redo);
    },
  };
}
