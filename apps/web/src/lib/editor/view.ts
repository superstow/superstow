import { baseKeymap } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { Node } from "prosemirror-model";
import { EditorState, type Transaction } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { schema } from "./schema";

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
};

export function createEditor(opts: CreateEditorOptions): EditorHandle {
  const saveKey = keymap({
    "Mod-s": () => opts.onSaveShortcut(),
  });

  const state = EditorState.create({
    doc: opts.initialDoc,
    schema,
    plugins: [
      history(),
      keymap({ "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo }),
      saveKey,
      keymap(baseKeymap),
    ],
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
  };
}
