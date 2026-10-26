import type { Node } from "prosemirror-model";
import { type EditorState, Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { schema } from "./schema";
import { docToMarkdown } from "./serialise";

/** Where the top-level block holding the cursor starts and ends, or null. */
export function currentBlockRange(state: EditorState): { from: number; to: number } | null {
  const { $from } = state.selection;
  if ($from.depth < 1) {
    // A node selection or gap cursor between blocks: the node after it, if any.
    const node = state.doc.nodeAt($from.pos);
    return node ? { from: $from.pos, to: $from.pos + node.nodeSize } : null;
  }
  return { from: $from.before(1), to: $from.after(1) };
}

/** One top-level block as Markdown, the same way the note is saved. */
export function blockMarkdown(node: Node): string {
  return docToMarkdown(schema.topNodeType.create(null, node)).trim();
}

const key = new PluginKey("blocks");

/**
 * The note as blocks. Every top-level block lifts on hover (CSS). The block
 * holding the cursor is marked current, which draws an accent edge while the
 * editor has focus, and carries a small toolbar to copy it as Markdown.
 */
export function blocksPlugin(): Plugin {
  return new Plugin({
    key,
    props: {
      decorations(state) {
        const range = currentBlockRange(state);
        if (!range) return DecorationSet.empty;
        return DecorationSet.create(state.doc, [
          Decoration.node(range.from, range.to, { class: "pm-block--current" }),
        ]);
      },
    },
    view(view) {
      return new BlockToolbar(view);
    },
  });
}

/** The floating toolbar on the current block. Plain DOM: it lives inside the
 *  editor's container and follows the block as the selection moves. */
class BlockToolbar {
  private readonly el: HTMLDivElement;
  private readonly copy: HTMLButtonElement;
  private resetLabel: ReturnType<typeof setTimeout> | null = null;
  private readonly resize: ResizeObserver | null;

  constructor(private readonly view: EditorView) {
    this.el = document.createElement("div");
    this.el.className = "pm-block-toolbar";
    this.el.setAttribute("role", "toolbar");
    this.el.setAttribute("aria-label", "Block");
    this.copy = document.createElement("button");
    this.copy.type = "button";
    this.copy.className = "pm-block-toolbar__btn";
    this.copy.setAttribute("aria-label", "Copy block as Markdown");
    this.copy.title = "Copy block";
    this.copy.innerHTML = '<span class="i-iconoir-copy icon-sm" aria-hidden="true"></span>';
    // Keep the editor's focus (and so the toolbar) through the click.
    this.copy.addEventListener("mousedown", (e) => e.preventDefault());
    this.copy.addEventListener("click", () => void this.copyBlock());
    this.el.append(this.copy);
    view.dom.parentElement?.append(this.el);
    // The block moves with the layout, not only with edits: a window resize
    // or a column opening beside it changes the editor's width.
    this.resize =
      typeof ResizeObserver === "function" ? new ResizeObserver(() => this.update()) : null;
    this.resize?.observe(view.dom);
    this.update();
  }

  update() {
    const range = currentBlockRange(this.view.state);
    const dom = range ? this.view.nodeDOM(range.from) : null;
    const host = this.el.offsetParent;
    if (!(dom instanceof HTMLElement) || !host) {
      this.el.hidden = true;
      return;
    }
    const block = dom.getBoundingClientRect();
    const box = host.getBoundingClientRect();
    this.el.hidden = false;
    this.el.style.top = `${block.top - box.top}px`;
    this.el.style.left = `${block.right - box.left}px`;
  }

  private async copyBlock() {
    const range = currentBlockRange(this.view.state);
    const node = range ? this.view.state.doc.nodeAt(range.from) : null;
    if (!node) return;
    try {
      await navigator.clipboard.writeText(blockMarkdown(node));
      this.copy.title = "Copied";
      this.copy.dataset.done = "";
    } catch {
      this.copy.title = "Couldn't copy";
    }
    if (this.resetLabel) clearTimeout(this.resetLabel);
    this.resetLabel = setTimeout(() => {
      this.copy.title = "Copy block";
      delete this.copy.dataset.done;
    }, 1500);
  }

  destroy() {
    this.resize?.disconnect();
    if (this.resetLabel) clearTimeout(this.resetLabel);
    this.el.remove();
  }
}
