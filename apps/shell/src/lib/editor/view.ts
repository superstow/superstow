import { baseKeymap, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { GapCursor, gapCursor } from "prosemirror-gapcursor";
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
import {
  DOMParser,
  Fragment,
  type MarkType,
  type Node,
  type NodeType,
  type ParseOptions,
  Slice,
} from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import {
  type Command,
  EditorState,
  Plugin,
  Selection,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import {
  addColumnAfter,
  addRowAfter,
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
import { type EmbedHandlers, embedPlugin, refreshEmbeds } from "./embeds";
import { type LinkSuggestHandlers, linkSuggestPlugin } from "./link-suggest";
import { safeUrl } from "./safe-url";
import { schema } from "./schema";
import {
  docToSave,
  refreshLinks,
  relinkDoc,
  scrollToHeading,
  type WikilinkHandlers,
  wikilinkPlugin,
  wikilinkRule,
} from "./wikilinks";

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
  /** There is text to link: a selection, or a link around the cursor. */
  canLink: boolean;
  can: { undo: boolean; redo: boolean };
};

type CreateEditorOptions = {
  container: HTMLElement;
  initialDoc: Node;
  /** Every changed doc, as it should be saved: a link being edited as text
   *  is handed over as the link it will become. */
  onChange: (doc: Node) => void;
  onSaveShortcut: () => boolean;
  /** Called with the selection's read-out after every transaction, for the
   *  toolbar's pressed and disabled states. */
  onStateChange?: (state: EditorStateSnapshot) => void;
  /** What links name and what opening one does. Without it links are made
   *  and edited, but neither opened nor marked unresolved. */
  links?: WikilinkHandlers;
  /** Suggests notes while a link is typed. */
  suggest?: LinkSuggestHandlers;
  /** What embeds name and show. Without it an embed shows as its source. */
  embeds?: EmbedHandlers;
  /** Run after the editor's own, for a surface's extras. */
  plugins?: ReadonlyArray<Plugin>;
};

export type EditorHandle = {
  destroy(): void;
  replaceDoc(doc: Node): void;
  focus(): void;
  /** Run a formatting command on the current selection, then refocus. */
  run(command: Command): void;
  /** Read something off the current state, such as the selected link. */
  read<T>(query: (state: EditorState) => T): T;
  /** Focus with the caret where a click at this point on screen, outside the
   *  text, belongs (see `selectionAtPoint`). */
  focusAt(x: number, y: number): void;
  /** Mark links again, after what they name has changed. */
  refreshLinks(): void;
  /** Draw embeds again where what they show has changed. */
  refreshEmbeds(): void;
  /** Rewrite links by their inner text (null leaves one), as a change to the
   *  doc that undo leaves alone. False when none changed. */
  relink(relink: (inner: string) => string | null): boolean;
  /** Move to the heading with this text; false when there is none. */
  scrollToHeading(heading: string): boolean;
  /** The element of the table the cursor is in, or null outside one. */
  tableAtSelection(): HTMLElement | null;
};

/**
 * Where a click at (x, y) in the blank space around the text puts the caret.
 * Below the text: the end of the note. Beside a line: that line, at the end
 * nearer the click, found by moving the point in to the text's own edge.
 *
 * Always a caret, never a block selected whole: a click that selected a rule,
 * math block or footnote definition would let the next key replace it.
 */
export function selectionAtPoint(view: EditorView, x: number, y: number): Selection {
  const { doc } = view.state;
  const box = view.dom.getBoundingClientRect();
  if (y < box.bottom) {
    const hit = view.posAtCoords({
      left: Math.min(Math.max(x, box.left + 1), box.right - 1),
      top: Math.max(y, box.top + 1),
    });
    if (hit) {
      const $pos = doc.resolve(hit.pos);
      const caret = Selection.findFrom($pos, 1, true) ?? Selection.findFrom($pos, -1, true);
      if (caret) return caret;
    }
  }
  return caretAtEnd(doc);
}

/** The caret at the end of the note: in its last text, or, when the note ends
 *  in a block with no text of its own (a rule, a footnote definition), a gap
 *  cursor after that block, where typing starts a new paragraph. */
function caretAtEnd(doc: Node): Selection {
  const end = Selection.atEnd(doc);
  return end instanceof TextSelection ? end : new GapCursor(doc.resolve(doc.content.size));
}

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

/** What the selection is in: its marks, block, list and quote. The toolbar
 *  and the list and quote toggles read it. Exported for unit tests. */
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
    canLink: linkRange(state) !== null,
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
      wikilinkRule,
    ],
  });
}

/** Toggle the selection's block between a heading of `level` and paragraph. */
export function setHeading(level: number) {
  return (state: EditorState, dispatch?: EditorView["dispatch"]) => {
    const active = blockActive(state, schema.nodes.heading, { level });
    return active
      ? setBlockType(schema.nodes.paragraph)(state, dispatch)
      : setBlockType(schema.nodes.heading, { level })(state, dispatch);
  };
}

/** A list made here, not typed: a dash, the most common Markdown bullet. */
const NEW_BULLET = { bullet: "-" } as const;

/** Wrap the selection in a list of `kind`, or lift it out if already in one. */
export function toggleList(kind: "bullet" | "ordered"): Command {
  return (state, dispatch) =>
    readEditorState(state).list === kind
      ? liftListItem(schema.nodes.list_item)(state, dispatch)
      : (kind === "bullet"
          ? wrapInList(schema.nodes.bullet_list, NEW_BULLET)
          : wrapInList(schema.nodes.ordered_list))(state, dispatch);
}

/** Wrap the selection in a quote, or lift it out of one. */
export const toggleBlockquote: Command = (state, dispatch) =>
  readEditorState(state).blockquote
    ? lift(state, dispatch)
    : wrapIn(schema.nodes.blockquote)(state, dispatch);

/** Turn the selection's block into code, or back into a paragraph. */
export const toggleCodeBlock: Command = (state, dispatch) =>
  setBlockType(
    blockActive(state, schema.nodes.code_block) ? schema.nodes.paragraph : schema.nodes.code_block,
  )(state, dispatch);

/** The table controls, while the cursor is in one. */
export const TABLE_ACTIONS = [
  { id: "row-below", label: "Add row below", glyph: "+row", run: addRowAfter },
  { id: "col-right", label: "Add column right", glyph: "+col", run: addColumnAfter },
  { id: "del-row", label: "Delete row", glyph: "-row", run: deleteRow },
  { id: "del-col", label: "Delete column", glyph: "-col", run: deleteColumn },
  { id: "del-table", label: "Delete table", icon: "i-iconoir-trash", run: deleteTable },
] as const satisfies ReadonlyArray<{
  id: string;
  label: string;
  glyph?: string;
  icon?: string;
  run: Command;
}>;

/** A bullet list whose item is an unticked task. */
export const insertTaskList: Command = (state, dispatch) => {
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
export function setLink(href: string | null): Command {
  return (state, dispatch) => {
    const range = linkRange(state);
    if (!range) return false;
    const type = schema.marks.link;
    const safe = href === null ? "" : safeUrl(href);
    const tr = state.tr.removeMark(range.from, range.to, type);
    if (safe) tr.addMark(range.from, range.to, type.create({ href: safe }));
    dispatch?.(tr);
    return true;
  };
}

/**
 * What a link edit applies to: the selected text, or with nothing selected,
 * the whole link around the cursor. Null for a bare cursor outside a link,
 * where there is no text to link.
 */
export function linkRange(state: EditorState): { from: number; to: number } | null {
  const { from, to, empty, $from } = state.selection;
  if (!empty) return { from, to };
  const type = schema.marks.link;
  const parent = $from.parent;
  const offset = $from.parentOffset;
  // The child holding the cursor, or the one just before it at its end.
  let at = parent.childBefore(offset);
  if (!at.node || !type.isInSet(at.node.marks)) at = parent.childAfter(offset);
  const mark = at.node ? type.isInSet(at.node.marks) : undefined;
  if (!at.node || !mark) return null;
  // Spread out across neighbouring children carrying the same link.
  let start = at.index;
  let end = at.index;
  while (start > 0 && mark.isInSet(parent.child(start - 1).marks)) start--;
  while (end < parent.childCount - 1 && mark.isInSet(parent.child(end + 1).marks)) end++;
  let pos = $from.start();
  for (let i = 0; i < start; i++) pos += parent.child(i).nodeSize;
  let size = 0;
  for (let i = start; i <= end; i++) size += parent.child(i).nodeSize;
  return { from: pos, to: pos + size };
}

/** The link on the selected text, for editing it. Searched across the
 *  selection: the link mark does not extend to the position where it starts,
 *  so the marks at the selection's start miss a link selected whole. */
export function linkHref(state: EditorState): string {
  const range = linkRange(state);
  if (!range) return "";
  let href = "";
  state.doc.nodesBetween(range.from, Math.max(range.to, range.from + 1), (node) => {
    const mark = schema.marks.link.isInSet(node.marks);
    if (!href && typeof mark?.attrs.href === "string") href = mark.attrs.href;
    return !href;
  });
  return href;
}

/**
 * Every plugin the note editor runs, in precedence order. Exported so tests can
 * drive a view with exactly the editor's behaviour.
 */
export function editorPlugins(
  onSaveShortcut: () => boolean,
  links?: WikilinkHandlers,
  suggest?: LinkSuggestHandlers,
  embeds?: EmbedHandlers,
): Plugin[] {
  const saveKey = keymap({
    "Mod-s": () => onSaveShortcut(),
  });

  // Marks + list editing. Placed BEFORE baseKeymap so list `Enter`/`Tab` win
  // inside lists; outside a list these commands return false and fall through.
  const editKeymap = keymap({
    "Mod-b": toggleMark(schema.marks.strong),
    "Mod-i": toggleMark(schema.marks.em),
    "Mod-`": toggleMark(schema.marks.code),
    // Heading shortcuts, beside the toolbar and the `# ` input rule. Toggles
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
    // First: while a link is being typed, its list takes the arrows, Enter
    // and Escape ahead of every other binding.
    ...(suggest ? [linkSuggestPlugin(suggest)] : []),
    buildInputRules(),
    history(),
    keymap({ "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo }),
    saveKey,
    // Ahead of every Enter binding: Enter on a selected link edits it.
    wikilinkPlugin(links),
    // Ahead of the Enter bindings too: Mod-Enter on a selected embed opens it.
    ...(embeds ? [embedPlugin(embeds)] : []),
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
  ];
}

/** Insert a horizontal rule; not in a table, where a block would split it. */
export const insertRule: Command = (state, dispatch) => {
  if (isInTable(state)) return false;
  dispatch?.(state.tr.replaceSelectionWith(schema.nodes.horizontal_rule.create()).scrollIntoView());
  return true;
};

/**
 * Reads typing back from the editor's own DOM with its newlines kept. The view
 * reads a changed text node with newlines turned into spaces, which would drop
 * every soft line break kept in that paragraph on the next keystroke. Its own
 * text nodes hold exactly the doc's text, so nothing needs normalising. Paste
 * keeps the default parser (`clipboardParser`), so pasted HTML is unchanged.
 */
class OwnDomParser extends DOMParser {
  override parse(dom: globalThis.Node, options: ParseOptions = {}): Node {
    const keep = options.preserveWhitespace === true ? "full" : options.preserveWhitespace;
    return super.parse(dom, { ...options, preserveWhitespace: keep });
  }
}

const ownDomParser = new OwnDomParser(schema, DOMParser.fromSchema(schema).rules);
const clipboardParser = DOMParser.fromSchema(schema);

export function createEditor(opts: CreateEditorOptions): EditorHandle {
  const state = EditorState.create({
    doc: opts.initialDoc,
    schema,
    plugins: [
      ...editorPlugins(opts.onSaveShortcut, opts.links, opts.suggest, opts.embeds),
      ...(opts.plugins ?? []),
    ],
  });

  const view = new EditorView(opts.container, {
    state,
    // A name and role for assistive tech.
    attributes: {
      role: "textbox",
      "aria-multiline": "true",
      "aria-label": "Note text",
    },
    domParser: ownDomParser,
    clipboardParser,
    dispatchTransaction(tr: Transaction) {
      const before = view.state.doc;
      const newState = view.state.apply(tr);
      view.updateState(newState);
      // A selection change alone still moves the toolbar's state.
      opts.onStateChange?.(readEditorState(newState));
      // The doc, not `tr`: a plugin's appended transaction can change it after
      // a selection change alone (a link re-formed as the caret leaves it).
      if (newState.doc !== before) opts.onChange(docToSave(newState));
    },
  });
  opts.onStateChange?.(readEditorState(view.state));

  return {
    destroy() {
      view.destroy();
    },
    replaceDoc(doc: Node) {
      const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content);
      view.dispatch(tr.setMeta("addToHistory", false));
    },
    focus() {
      view.focus();
    },
    run(command) {
      command(view.state, view.dispatch, view);
      view.focus();
    },
    read(query) {
      return query(view.state);
    },
    focusAt(x, y) {
      view.dispatch(view.state.tr.setSelection(selectionAtPoint(view, x, y)));
      view.focus();
    },
    refreshLinks() {
      refreshLinks(view);
    },
    refreshEmbeds() {
      refreshEmbeds(view);
    },
    relink(relink) {
      const tr = relinkDoc(view.state, relink);
      if (tr) view.dispatch(tr);
      return tr !== null;
    },
    scrollToHeading(heading) {
      return scrollToHeading(view, heading);
    },
    tableAtSelection() {
      const { $from } = view.state.selection;
      for (let d = $from.depth; d > 0; d--) {
        if ($from.node(d).type.spec.tableRole !== "table") continue;
        const dom = view.nodeDOM($from.before(d));
        return dom instanceof HTMLElement ? dom : null;
      }
      return null;
    },
  };
}
