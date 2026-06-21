import { baseKeymap, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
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
import type { MarkType, Node, NodeType } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { EditorState, Plugin, type Transaction } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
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
  can: { undo: boolean; redo: boolean };
  /** Whether the selection is a caret (empty) — the selection bubble shows
   *  only on a non-empty selection. */
  selectionEmpty: boolean;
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
  /** Viewport-coord bounding box of the current selection, or null when the
   *  selection is a caret. Used to anchor the selection bubble. */
  selectionRect(): { left: number; right: number; top: number; bottom: number } | null;
  /* ── Formatting commands (dispatch then refocus the surface) ── */
  toggleMark(name: Exclude<MarkName, "link">): void;
  setBlock(name: BlockName): void;
  toggleList(kind: "bullet" | "ordered"): void;
  toggleBlockquote(): void;
  insertHorizontalRule(): void;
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
    can: { undo: undo(state), redo: redo(state) },
    selectionEmpty: state.selection.empty,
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

export function createEditor(opts: CreateEditorOptions): EditorHandle {
  const saveKey = keymap({
    "Mod-s": () => opts.onSaveShortcut(),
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

  const state = EditorState.create({
    doc: opts.initialDoc,
    schema,
    plugins: [
      buildInputRules(),
      history(),
      keymap({ "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo }),
      saveKey,
      editKeymap,
      taskToggle,
      keymap(baseKeymap),
    ],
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
    selectionRect() {
      const { from, to, empty } = view.state.selection;
      if (empty) return null;
      const start = view.coordsAtPos(from);
      const end = view.coordsAtPos(to);
      return {
        left: Math.min(start.left, end.left),
        right: Math.max(start.right, end.right),
        top: Math.min(start.top, end.top),
        bottom: Math.max(start.bottom, end.bottom),
      };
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
      const hr = schema.nodes.horizontal_rule;
      view.dispatch(view.state.tr.replaceSelectionWith(hr.create()).scrollIntoView());
      view.focus();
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
