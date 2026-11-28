import type { Node } from "prosemirror-model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { type OpenLink, openLinkAt } from "@/lib/notes/link-suggest";
import { schema } from "./schema";
import { markdownToDoc } from "./serialise";
import { linkNode } from "./wikilinks";

/**
 * The editor's side of link suggestions (see `lib/notes/link-suggest`): it
 * says when a link is being typed and where, hands the list its keys while
 * one is, and turns a choice into a link. Typing opens it; moving the caret
 * keeps it only while the caret stays in the same link, so a caret put after
 * an old `[[` does not open a list. The list itself is the caller's.
 */

/** A link being typed: its `[[` at `from`, the caret at `to`. */
export type SuggestAt = { readonly link: OpenLink; readonly from: number; readonly to: number };

export type LinkSuggestHandlers = {
  /** The link being typed, or null when there is none (or the editor lost
   *  focus). Called as either changes. */
  update(at: SuggestAt | null, view: EditorView): void;
  /** A key pressed while a link is being typed: true when the list took it. */
  keydown(event: KeyboardEvent): boolean;
};

/** Where the `[[` being suggested for starts, while one is. */
const key = new PluginKey<number | null>("link-suggest");

/** Meta that ends the link being suggested for. */
const CLOSE = "close";

/** A character for each position that is not text: an atom, or the edges of
 *  an inline node, so the text's offsets are the doc's. Never part of a link. */
const NOT_TEXT = "\ufffc";

/** The link being typed at the caret, if any. Not in code. */
function openAt(state: EditorState): SuggestAt | null {
  const sel = state.selection;
  if (!(sel instanceof TextSelection) || !sel.empty) return null;
  const $pos = sel.$from;
  const parent = $pos.parent;
  if (!parent.isTextblock || parent.type.spec.code) return null;
  const end = $pos.parentOffset;
  let before = "";
  parent.forEach((child, offset) => {
    if (offset >= end) return;
    const take = end - offset;
    before += child.isText
      ? (child.text ?? "").slice(0, take)
      : NOT_TEXT.repeat(Math.min(child.nodeSize, take));
  });
  const link = openLinkAt(before);
  if (!link) return null;
  const from = $pos.start() + link.start;
  if (state.doc.rangeHasMark(from, sel.from, schema.marks.code)) return null;
  if (schema.marks.code.isInSet(state.storedMarks ?? $pos.marks())) return null;
  return { link, from, to: sel.from };
}

/** Whether `tr` is typing: a change made here, not a rewrite from elsewhere
 *  (those stay out of undo history). */
const typed = (tr: Transaction) => tr.docChanged && tr.getMeta("addToHistory") !== false;

const sameAt = (a: SuggestAt | null, b: SuggestAt | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.from === b.from &&
    a.to === b.to &&
    JSON.stringify(a.link) === JSON.stringify(b.link));

/** The editor's link suggestions. */
export function linkSuggestPlugin(handlers: LinkSuggestHandlers): Plugin<number | null> {
  return new Plugin<number | null>({
    key,
    state: {
      init: () => null,
      apply(tr, prev, _old, state) {
        if (tr.getMeta(key) === CLOSE) return null;
        // Only typing opens one: with none open, skip reading the paragraph
        // on every caret move.
        const isTyping = typed(tr);
        if (prev === null && !isTyping) return null;
        const at = openAt(state);
        if (!at) return null;
        if (isTyping) return at.from;
        return prev !== null && tr.mapping.map(prev) === at.from ? at.from : null;
      },
    },
    view(view) {
      let last: SuggestAt | null = null;
      const report = (at: SuggestAt | null) => {
        if (sameAt(at, last)) return;
        last = at;
        handlers.update(at, view);
      };
      return {
        update(view) {
          report(key.getState(view.state) !== null ? openAt(view.state) : null);
        },
        destroy() {
          report(null);
        },
      };
    },
    props: {
      handleKeyDown(view, event) {
        if (key.getState(view.state) === null || event.isComposing) return false;
        return handlers.keydown(event);
      },
      handleDOMEvents: {
        // Leaving the editor ends it: coming back does not reopen the list.
        blur(view) {
          if (key.getState(view.state) !== null) {
            view.dispatch(view.state.tr.setMeta(key, CLOSE).setMeta("addToHistory", false));
          }
          return false;
        },
      },
    },
  });
}

/**
 * The link `inner` in place of the one being typed from `from` to the caret
 * (and any `]]` already after it), with the caret after it.
 */
export function insertLink(state: EditorState, from: number, inner: string): Transaction {
  const caret = state.selection.from;
  const to =
    state.doc.textBetween(caret, Math.min(caret + 2, state.doc.content.size)) === "]]"
      ? caret + 2
      : caret;
  const marks = state.doc.resolve(from + 1).marks();
  const tr = state.tr.replaceWith(from, to, linkNode(inner, marks));
  const after = tr.mapping.map(to);
  return tr.setSelection(TextSelection.create(tr.doc, after)).scrollIntoView();
}

/** The text of every heading in `markdown`, in order: what a link's `#`
 *  can point at, as the editor finds them (formatting dropped, code not). */
export function noteHeadings(markdown: string): ReadonlyArray<string> {
  const out: string[] = [];
  markdownToDoc(markdown).descendants((node: Node) => {
    if (node.type === schema.nodes.heading) out.push(node.textContent.trim());
    return node.isBlock && !node.isTextblock;
  });
  return out.filter((h) => h.length > 0);
}
