import type { Node } from "prosemirror-model";
import { Plugin } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";

/**
 * Shows the paragraphs `isMarked` picks out by their words, as `.marked-line`,
 * with no mark in the text: a review's merge markers. A paragraph is styled
 * while its words are a marker's and plain once they are not, so text typed
 * over one never takes on its look.
 */
export function markedLinesPlugin(isMarked: (text: string) => boolean): Plugin {
  const decorate = (doc: Node) => {
    const marked: Decoration[] = [];
    doc.forEach((node, pos) => {
      if (node.type.name === "paragraph" && isMarked(node.textContent)) {
        marked.push(Decoration.node(pos, pos + node.nodeSize, { class: "marked-line" }));
      }
    });
    return DecorationSet.create(doc, marked);
  };
  return new Plugin<DecorationSet>({
    state: {
      init: (_, state) => decorate(state.doc),
      apply: (tr, set) => (tr.docChanged ? decorate(tr.doc) : set),
    },
    props: {
      decorations(state) {
        return this.getState(state);
      },
    },
  });
}
