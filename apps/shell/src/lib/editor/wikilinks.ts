import { InputRule } from "prosemirror-inputrules";
import type { Mark, Node } from "prosemirror-model";
import {
  type Command,
  type EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { relinkText } from "@/lib/notes/text-links";
import { NOT_IN_TYPED_LINK } from "./link-syntax";
import { tableSource, tableUntouched } from "./markdown-extensions";
import { schema } from "./schema";
import { markdownToDoc } from "./serialise";

/**
 * Links to other notes in the editor (the `wikilink` atom, `[[Name]]`).
 *
 * - Typing `[[Name]]` makes one (`wikilinkRule`), so it saves as a link and
 *   not as escaped brackets. Not in code, not after `!` (an embed) or `\`.
 * - A click on one, or Mod-Enter with it selected, opens it.
 * - Enter with it selected (the arrow keys select it), Alt-click, or a long
 *   press on a touch screen turns it back into its text, `[[Name]]`, with the
 *   caret before the closing brackets. It becomes a link again when the caret
 *   leaves that text or the editor loses focus, and is saved as a link even
 *   while it is being edited (`docToSave`).
 * - One that names no note is marked `mv-wikilink--unresolved`.
 *
 * What a link names, and what opening it does, is the caller's: this module
 * knows only the link's inner text.
 */

/** What the editor can do for a link being opened in it. */
export type LinkHere = {
  /** Move to the heading with this text. False when the note has none. */
  scrollToHeading(heading: string): boolean;
};

export type WikilinkHandlers = {
  /** Whether a link's inner text names a note. */
  resolves(inner: string): boolean;
  /** Open the link, from a click or Mod-Enter. */
  open(inner: string, here: LinkHere): void;
};

type LinkState = {
  /** Unresolved links, marked. */
  readonly marks: DecorationSet;
  /** The link being edited as text, while it is. */
  readonly editing: { readonly from: number; readonly to: number } | null;
};

type LinkMeta = { refresh?: true; editing?: LinkState["editing"]; reform?: true };

const key = new PluginKey<LinkState>("wikilinks");

/** Text that is one link, as typed or as unwrapped for editing. Not after an
 *  `!` (an embed) or a `\` (escaped). */
const LINK_TEXT = new RegExp(String.raw`(?<![!\\])\[\[([^${NOT_IN_TYPED_LINK}]+)\]\]`, "g");

/** `[[Name]]` typed becomes a link. */
export const wikilinkRule = new InputRule(
  new RegExp(`${LINK_TEXT.source}$`),
  (state, match, start, end) => {
    const inner = match[1];
    if (!inner?.trim()) return null;
    const $start = state.doc.resolve(start);
    if ($start.parent.type.spec.code) return null;
    const marks = state.storedMarks ?? $start.marks();
    if (schema.marks.code.isInSet(marks)) return null;
    if (state.doc.rangeHasMark(start, end, schema.marks.code)) return null;
    return state.tr.replaceWith(start, end, linkNode(inner, marks));
  },
);

/** A link node carrying `marks`, less a link mark: a link inside a link has
 *  no way to be written. */
export function linkNode(inner: string, marks: ReadonlyArray<Mark>): Node {
  const kept = marks.filter((m) => m.type !== schema.marks.link);
  return schema.nodes.wikilink.create({ inner }, null, kept);
}

/** The link selected whole, with where it is. */
function selectedLink(state: EditorState): { node: Node; pos: number } | null {
  const sel = state.selection;
  if (!(sel instanceof NodeSelection) || sel.node.type !== schema.nodes.wikilink) return null;
  return { node: sel.node, pos: sel.from };
}

/** Enter on a selected link: its text, to edit, with the caret before `]]`. */
export const editLink: Command = (state, dispatch) => {
  const link = selectedLink(state);
  if (!link) return false;
  if (dispatch) {
    const inner = link.node.attrs.inner as string;
    const text = schema.text(`[[${inner}]]`, link.node.marks);
    const tr = state.tr.replaceWith(link.pos, link.pos + link.node.nodeSize, text);
    const to = link.pos + text.nodeSize;
    tr.setSelection(TextSelection.create(tr.doc, to - 2));
    dispatch(tr.setMeta(key, { editing: { from: link.pos, to } } satisfies LinkMeta));
  }
  return true;
};

/** Every link in `doc` between `from` and `to`, with where it is. */
function linksBetween(
  doc: Node,
  from: number,
  to: number,
  each: (node: Node, pos: number) => void,
) {
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.type === schema.nodes.wikilink) each(node, pos);
    return !node.isLeaf;
  });
}

/** Marks for the unresolved links between `from` and `to`. */
function unresolvedMarks(
  doc: Node,
  from: number,
  to: number,
  handlers: WikilinkHandlers,
): Decoration[] {
  const out: Decoration[] = [];
  linksBetween(doc, from, to, (node, pos) => {
    if (!handlers.resolves(node.attrs.inner as string)) {
      out.push(Decoration.node(pos, pos + node.nodeSize, { class: "mv-wikilink--unresolved" }));
    }
  });
  return out;
}

/** The ranges of `tr`'s new doc that its steps wrote. */
function changedRanges(tr: Transaction): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  tr.mapping.maps.forEach((map, i) => {
    const rest = tr.mapping.slice(i + 1);
    map.forEach((_from, _to, start, end) => {
      out.push([rest.map(start, -1), rest.map(end, 1)]);
    });
  });
  return out;
}

/**
 * The text link around the edited range turned back into a link, when it
 * still is one. Searched in the textblock the range is in.
 */
function reform(
  state: EditorState,
  editing: NonNullable<LinkState["editing"]>,
): Transaction | null {
  const doc = state.doc;
  if (editing.from > doc.content.size) return null;
  const $from = doc.resolve(editing.from);
  const block = $from.parent;
  if (!block.isTextblock || block.type.spec.code) return null;
  const start = $from.start();
  let tr: Transaction | null = null;
  block.forEach((child, offset) => {
    if (!child.isText || schema.marks.code.isInSet(child.marks)) return;
    const text = child.text ?? "";
    for (const m of text.matchAll(LINK_TEXT)) {
      const from = start + offset + (m.index ?? 0);
      const to = from + m[0].length;
      if (to < editing.from || from > editing.to) continue;
      tr ??= state.tr;
      const at = tr.mapping.map(from);
      tr.replaceWith(at, tr.mapping.map(to), linkNode(m[1] ?? "", child.marks));
    }
  });
  return tr;
}

/**
 * `state`'s doc as it should be saved: a link being edited as text goes out as
 * the link it becomes when the caret leaves it, so closing the page meanwhile
 * does not keep it as escaped brackets. Text that is no longer a link stays
 * text.
 */
export function docToSave(state: EditorState): Node {
  const editing = key.getState(state)?.editing;
  return (editing && reform(state, editing)?.doc) || state.doc;
}

/** How long a touch rests on a link before it is edited rather than opened. */
export const LONG_PRESS_MS = 500;

/** The position of the link drawn as `dom`, or -1. */
function linkAtDom(view: EditorView, dom: Element): number {
  let at = -1;
  linksBetween(view.state.doc, 0, view.state.doc.content.size, (_node, pos) => {
    if (at < 0 && view.nodeDOM(pos) === dom) at = pos;
  });
  return at;
}

/** A touch resting on a link: its timer, and whether it fired. */
type Press = { timer: ReturnType<typeof setTimeout> | null; fired: boolean };

/** The editor's link behaviour. Without handlers links are made and edited,
 *  but neither opened nor marked. */
export function wikilinkPlugin(handlers?: WikilinkHandlers): Plugin<LinkState> {
  const here = (view: EditorView): LinkHere => ({
    scrollToHeading: (heading) => scrollToHeading(view, heading),
  });
  const open = (view: EditorView, node: Node) =>
    handlers?.open(node.attrs.inner as string, here(view));
  const all = (doc: Node) =>
    handlers
      ? DecorationSet.create(doc, unresolvedMarks(doc, 0, doc.content.size, handlers))
      : DecorationSet.empty;

  // Per view: one plugin may serve more than one.
  const presses = new WeakMap<EditorView, Press>();
  const endPress = (view: EditorView) => {
    const press = presses.get(view);
    if (press?.timer) clearTimeout(press.timer);
    presses.delete(view);
    return press?.fired === true;
  };

  return new Plugin<LinkState>({
    key,
    state: {
      init: (_config, state) => ({ marks: all(state.doc), editing: null }),
      apply(tr, prev, _old, state) {
        const meta = tr.getMeta(key) as LinkMeta | undefined;
        let marks = prev.marks;
        if (meta?.refresh) marks = all(state.doc);
        else if (tr.docChanged && handlers) {
          marks = marks.map(tr.mapping, tr.doc);
          for (const [from, to] of changedRanges(tr)) {
            // Marks touching the change go, and every link they or the change
            // cover is looked at again: one right beside it is kept.
            const stale = marks.find(from, to);
            const lo = Math.min(from, ...stale.map((d) => d.from));
            const hi = Math.max(to, ...stale.map((d) => d.to));
            marks = marks.remove(stale).add(tr.doc, unresolvedMarks(tr.doc, lo, hi, handlers));
          }
        }
        let editing = meta?.editing !== undefined ? meta.editing : prev.editing;
        if (editing && meta?.editing === undefined && tr.docChanged) {
          const from = tr.mapping.map(editing.from, -1);
          const to = tr.mapping.map(editing.to, 1);
          editing = from < to ? { from, to } : null;
        }
        return { marks, editing };
      },
    },
    appendTransaction(trs, _old, state) {
      const editing = key.getState(state)?.editing;
      if (!editing) return null;
      const { from, to } = state.selection;
      const reforming = trs.some((tr) => (tr.getMeta(key) as LinkMeta | undefined)?.reform);
      if (!reforming && from > editing.from && to < editing.to) return null;
      const tr = reform(state, editing) ?? state.tr;
      return tr.setMeta(key, { editing: null } satisfies LinkMeta).setMeta("addToHistory", false);
    },
    props: {
      decorations: (state) => key.getState(state)?.marks,
      handleClickOn(view, _pos, node, nodePos, event, direct) {
        if (!handlers || !direct || node.type !== schema.nodes.wikilink) return false;
        if (event.button !== 0) return false;
        // Alt-click edits it, as Enter does with it selected.
        if (event.altKey) {
          view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, nodePos)));
          return editLink(view.state, view.dispatch);
        }
        open(view, node);
        return true;
      },
      handleKeyDown(view, event) {
        if (event.key !== "Enter" || event.shiftKey || event.altKey) return false;
        const link = selectedLink(view.state);
        if (!link) return false;
        if (event.ctrlKey || event.metaKey) {
          if (!handlers) return false;
          open(view, link.node);
          return true;
        }
        return editLink(view.state, view.dispatch);
      },
      handleDOMEvents: {
        // A touch screen has no Alt-click and no keys to select a link with:
        // a long press on one edits it, as Enter does. A tap still opens it.
        touchstart(view, event) {
          endPress(view);
          if (!handlers || !view.editable) return false;
          const target = event.target instanceof Element ? event.target : null;
          const dom = target?.closest(".mv-wikilink");
          if (!dom || !view.dom.contains(dom)) return false;
          const press: Press = { timer: null, fired: false };
          press.timer = setTimeout(() => {
            press.timer = null;
            const pos = linkAtDom(view, dom);
            if (pos < 0) return;
            press.fired = true;
            view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, pos)));
            editLink(view.state, view.dispatch);
            view.focus();
          }, LONG_PRESS_MS);
          presses.set(view, press);
          return false;
        },
        touchmove(view) {
          // A scroll or a drag, not a press.
          if (!presses.get(view)?.fired) endPress(view);
          return false;
        },
        touchend(view, event) {
          if (!endPress(view)) return false;
          // No click follows a cancelled lift, so the link is not opened too.
          event.preventDefault();
          return true;
        },
        touchcancel(view) {
          endPress(view);
          return false;
        },
        blur(view) {
          if (key.getState(view.state)?.editing) {
            view.dispatch(view.state.tr.setMeta(key, { reform: true } satisfies LinkMeta));
          }
          return false;
        },
      },
    },
  });
}

/** Mark links again: what they name has changed. */
export function refreshLinks(view: EditorView): void {
  view.dispatch(
    view.state.tr.setMeta(key, { refresh: true } satisfies LinkMeta).setMeta("addToHistory", false),
  );
}

/**
 * A transaction passing each link's and embed's inner text through `relink`
 * (null leaves it), kept out of undo history: it follows a rename made
 * elsewhere, which undo here should not take back. Null when none changes.
 *
 * A table nobody has edited is relinked in its source too, as the note's text
 * is when it is closed, and keeps that source, so it saves the same text either
 * way: written from its cells, it would lose its layout. Its cells are still
 * relinked in place, which keeps their marks and the caret in them. Where the
 * two disagree on its links, it is written from its cells.
 */
export function relinkDoc(
  state: EditorState,
  relink: (inner: string) => string | null,
): Transaction | null {
  let tr: Transaction | null = null;
  const tables: Array<{ pos: number; raw: string }> = [];
  state.doc.descendants((node, pos) => {
    if (node.type === schema.nodes.table && tableUntouched(node)) {
      const raw = relinkText(node.attrs.raw as string, relink);
      if (raw === null) return false;
      tables.push({ pos, raw });
      return true;
    }
    if (node.type !== schema.nodes.wikilink && node.type !== schema.nodes.embed) return;
    const next = relink(node.attrs.inner as string);
    if (next === null || next === node.attrs.inner) return;
    tr ??= state.tr;
    tr.setNodeAttribute(pos, "inner", next);
  });
  // Attribute steps only: no position has moved.
  for (const { pos, raw } of tables) {
    tr ??= state.tr;
    const table = tr.doc.nodeAt(pos);
    if (!table || linkInners(table) !== linkInners(markdownToDoc(raw))) continue;
    tr.setNodeAttribute(pos, "raw", raw).setNodeAttribute(pos, "source", tableSource(table));
  }
  const done = tr as Transaction | null;
  return done?.docChanged ? done.setMeta("addToHistory", false) : null;
}

/** The inner text of every link and embed in `node`, in order, as one string. */
function linkInners(node: Node): string {
  const inners: string[] = [];
  node.descendants((child) => {
    if (child.type === schema.nodes.wikilink || child.type === schema.nodes.embed) {
      inners.push(`${child.type.name}:${child.attrs.inner as string}`);
    }
  });
  return JSON.stringify(inners);
}

/** A heading in a document: the node, where it starts, and its index in its parent. */
export type HeadingAt = { readonly node: Node; readonly pos: number; readonly index: number };

/**
 * The heading a link to `heading` names: its text matched with case and
 * surrounding space ignored, and for `A#B` a heading `B` too, the whole text
 * tried first. `topLevel` looks at the document's own blocks only; otherwise a
 * heading inside a quote, list or callout counts too. Null when there is none.
 */
export function findHeading(doc: Node, heading: string, topLevel = false): HeadingAt | null {
  const wanted = [heading, heading.slice(heading.lastIndexOf("#") + 1)].map((h) =>
    h.trim().toLowerCase(),
  );
  for (const want of wanted) {
    const named = (node: Node) =>
      node.type === schema.nodes.heading && node.textContent.trim().toLowerCase() === want;
    let found = null as HeadingAt | null;
    if (topLevel) {
      doc.forEach((node, pos, index) => {
        if (found === null && named(node)) found = { node, pos, index };
      });
    } else {
      doc.descendants((node, pos, _parent, index) => {
        if (found !== null) return false;
        if (named(node)) found = { node, pos, index };
        return node.isBlock && !node.isTextblock;
      });
    }
    if (found !== null) return found;
  }
  return null;
}

/**
 * Put the caret at the start of the heading `heading` names (see `findHeading`)
 * and scroll it to the top. False when there is none.
 */
export function scrollToHeading(view: EditorView, heading: string): boolean {
  const found = findHeading(view.state.doc, heading)?.pos;
  if (found === undefined) return false;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, found + 1)));
  const dom = view.nodeDOM(found);
  if (dom instanceof HTMLElement) dom.scrollIntoView?.({ block: "start" });
  return true;
}
