import type { EditorState } from "prosemirror-state";
import { Plugin } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";

/**
 * A composer doc is "visually empty" when it has a single paragraph
 * with no content. That's the shape `emptyComposerDoc()` produces and
 * the state the editor falls back to whenever the user deletes
 * everything they've typed.
 *
 * Heading-only or code-block-only docs are NOT empty — the user has
 * committed to a structural block and the placeholder would be
 * misleading.
 */
function isVisuallyEmpty(state: EditorState): boolean {
  const { doc } = state;
  if (doc.childCount !== 1) return false;
  const only = doc.firstChild;
  if (!only || only.type.name !== "paragraph") return false;
  return only.content.size === 0;
}

/**
 * Marker class the plugin stamps on the editor's DOM so the CSS rule
 * can scope its `position: relative` + `::before` placeholder to ONLY
 * editors that opted in. Without this, a global selector like
 * `.mondview-editor .ProseMirror` would also apply to the drafting
 * editor (which shares the class) — establishing a positioning context
 * on a surface that didn't ask for one.
 */
export const PLACEHOLDER_HOST_CLASS = "composer-placeholder-host";

/**
 * Toggles a `data-placeholder` attribute on the editor's outer DOM
 * node whenever the doc is empty. CSS surfaces the text via a
 * `::before` pseudo-element so the placeholder takes no part in the
 * doc (no schema change, no risk of accidental selection or copy).
 *
 * The attribute value carries the placeholder text itself, so the
 * CSS rule can read `content: attr(data-placeholder)` and a future
 * caller can pass a different prompt without touching the stylesheet.
 */
export function composerPlaceholderPlugin(text: string): Plugin {
  return new Plugin({
    view(editorView) {
      editorView.dom.classList.add(PLACEHOLDER_HOST_CLASS);
      sync(editorView, text);
      return {
        update(view) {
          sync(view, text);
        },
        destroy() {
          editorView.dom.classList.remove(PLACEHOLDER_HOST_CLASS);
          editorView.dom.removeAttribute("data-placeholder");
        },
      };
    },
  });
}

function sync(view: EditorView, text: string): void {
  if (isVisuallyEmpty(view.state)) {
    view.dom.setAttribute("data-placeholder", text);
  } else {
    view.dom.removeAttribute("data-placeholder");
  }
}

// Exposed for unit testing — the visual-empty predicate is the part
// most likely to need adjustment as the schema grows.
export const _internal = { isVisuallyEmpty };
