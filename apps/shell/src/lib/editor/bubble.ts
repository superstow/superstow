import { type Command, type EditorState, Plugin, TextSelection } from "prosemirror-state";
import { isInTable } from "prosemirror-tables";
import type { EditorView } from "prosemirror-view";

/** A button in a floating bar. */
export type BubbleAction = {
  readonly id: string;
  readonly label: string;
  /** An iconoir class, or a short typographic glyph where no icon says it. */
  readonly icon?: string;
  readonly glyph?: string;
  /** Lit while it applies to the selection. */
  readonly active?: (state: EditorState) => boolean;
  readonly run: Command;
};

export type BubbleOptions = {
  /** Text marks: bold, italic, code. */
  readonly marks: ReadonlyArray<BubbleAction>;
  /** What the selected lines are: headings, lists, quote. */
  readonly blocks: ReadonlyArray<BubbleAction>;
  /** The link mark: whether it is on, and how to set or clear it. */
  readonly link: {
    readonly active: (state: EditorState) => boolean;
    readonly href: (state: EditorState) => string;
    readonly set: (href: string | null) => Command;
  };
  /** Shown above a table while the cursor is in it. */
  readonly table: ReadonlyArray<BubbleAction>;
};

/** Text selected, outside code where marks don't apply. */
function hasTextSelection(state: EditorState): boolean {
  const { selection } = state;
  return (
    selection instanceof TextSelection && !selection.empty && selection.$from.parent.isTextblock
  );
}

/**
 * The floating formatting controls, in place of a toolbar over the note:
 * selecting text brings up a small bar above it (bold, italic, code, a link,
 * headings, lists, quote), and the cursor in a table brings up the table's
 * row and column controls above the table. The keyboard shortcuts and
 * Markdown typing still do all of this without them.
 */
export function bubblePlugin(options: BubbleOptions): Plugin {
  return new Plugin({
    view(view) {
      return new BubbleView(view, options);
    },
  });
}

function button(action: BubbleAction, onRun: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "pm-bubble__btn";
  b.setAttribute("aria-label", action.label);
  b.title = action.label;
  if (action.icon) {
    const icon = document.createElement("span");
    icon.className = `${action.icon} icon-sm`;
    icon.setAttribute("aria-hidden", "true");
    b.append(icon);
  } else {
    const glyph = document.createElement("span");
    glyph.className = "pm-bubble__glyph";
    glyph.setAttribute("aria-hidden", "true");
    glyph.textContent = action.glyph ?? "";
    b.append(glyph);
  }
  // Keep the editor's selection through the click.
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", onRun);
  return b;
}

function separator(): HTMLSpanElement {
  const s = document.createElement("span");
  s.className = "pm-bubble__sep";
  s.setAttribute("aria-hidden", "true");
  return s;
}

class BubbleView {
  private readonly bar: HTMLDivElement;
  private readonly tableBar: HTMLDivElement;
  private readonly linkForm: HTMLFormElement;
  private readonly linkInput: HTMLInputElement;
  private readonly toggles: Array<{ el: HTMLButtonElement; action: BubbleAction }> = [];
  private readonly linkButton: HTMLButtonElement;
  private editingLink = false;
  private readonly onFocusChange = () => this.update();

  constructor(
    private readonly view: EditorView,
    private readonly options: BubbleOptions,
  ) {
    const run = (action: BubbleAction) => () => {
      action.run(view.state, view.dispatch, view);
      view.focus();
    };

    this.bar = document.createElement("div");
    this.bar.className = "pm-bubble";
    this.bar.setAttribute("role", "toolbar");
    this.bar.setAttribute("aria-label", "Formatting");
    this.bar.hidden = true;

    for (const action of options.marks) {
      const el = button(action, run(action));
      this.toggles.push({ el, action });
      this.bar.append(el);
    }
    this.linkButton = button(
      { id: "link", label: "Link", icon: "i-iconoir-link", run: () => true },
      () => this.openLink(),
    );
    this.bar.append(this.linkButton, separator());
    for (const action of options.blocks) {
      const el = button(action, run(action));
      this.toggles.push({ el, action });
      this.bar.append(el);
    }

    // The link field replaces the buttons while it is open.
    this.linkForm = document.createElement("form");
    this.linkForm.className = "pm-bubble__link";
    this.linkForm.hidden = true;
    this.linkInput = document.createElement("input");
    this.linkInput.type = "url";
    this.linkInput.placeholder = "Paste a link, Enter to apply";
    this.linkInput.setAttribute("aria-label", "Link address");
    this.linkInput.spellcheck = false;
    this.linkForm.append(this.linkInput);
    this.linkForm.addEventListener("submit", (e) => {
      e.preventDefault();
      this.closeLink(this.linkInput.value.trim() || null);
    });
    this.linkInput.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      this.closeLink(undefined);
    });
    this.linkInput.addEventListener("blur", () => {
      if (this.editingLink) this.closeLink(undefined, false);
    });
    this.bar.append(this.linkForm);

    this.tableBar = document.createElement("div");
    this.tableBar.className = "pm-bubble pm-bubble--table";
    this.tableBar.setAttribute("role", "toolbar");
    this.tableBar.setAttribute("aria-label", "Table");
    this.tableBar.dataset.testid = "table-controls";
    this.tableBar.hidden = true;
    for (const action of options.table) this.tableBar.append(button(action, run(action)));

    const host = view.dom.parentElement;
    host?.append(this.bar, this.tableBar);
    view.dom.addEventListener("focus", this.onFocusChange);
    view.dom.addEventListener("blur", this.onFocusChange);
    this.update();
  }

  private openLink() {
    this.editingLink = true;
    this.linkInput.value = this.options.link.href(this.view.state);
    for (const child of this.bar.children) {
      if (child !== this.linkForm) (child as HTMLElement).hidden = true;
    }
    this.linkForm.hidden = false;
    this.linkInput.focus();
  }

  /** `href` undefined leaves the link as it was; null removes it. */
  private closeLink(href: string | null | undefined, refocus = true) {
    this.editingLink = false;
    for (const child of this.bar.children) (child as HTMLElement).hidden = false;
    this.linkForm.hidden = true;
    if (href !== undefined) this.options.link.set(href)(this.view.state, this.view.dispatch);
    if (refocus) this.view.focus();
    this.update();
  }

  update() {
    const { state } = this.view;
    // The editor's container, which is positioned; both bars live in it.
    const host = this.view.dom.parentElement;
    const focused = this.view.hasFocus() || this.editingLink;
    const box = host?.getBoundingClientRect();

    // The selection bar.
    if (!box || !focused || !hasTextSelection(state)) {
      this.bar.hidden = true;
    } else {
      for (const { el, action } of this.toggles) {
        el.setAttribute("aria-pressed", String(action.active?.(state) ?? false));
      }
      this.linkButton.setAttribute("aria-pressed", String(this.options.link.active(state)));
      const start = this.view.coordsAtPos(state.selection.from);
      const end = this.view.coordsAtPos(state.selection.to);
      this.bar.hidden = false;
      const top = Math.min(start.top, end.top) - box.top;
      const middle = (start.left + end.left) / 2 - box.left;
      this.bar.style.top = `${top}px`;
      this.bar.style.left = `${Math.max(middle, 0)}px`;
    }

    // The table bar, while the cursor is in a table and nothing is selected.
    const table = isInTable(state) && !hasTextSelection(state) ? this.tableElement() : null;
    if (!box || !focused || !table) {
      this.tableBar.hidden = true;
    } else {
      const rect = table.getBoundingClientRect();
      this.tableBar.hidden = false;
      this.tableBar.style.top = `${rect.top - box.top}px`;
      this.tableBar.style.left = `${rect.left - box.left}px`;
    }
  }

  private tableElement(): HTMLElement | null {
    const at = this.view.domAtPos(this.view.state.selection.from).node;
    const el = at instanceof HTMLElement ? at : at.parentElement;
    return el?.closest("table") ?? null;
  }

  destroy() {
    this.view.dom.removeEventListener("focus", this.onFocusChange);
    this.view.dom.removeEventListener("blur", this.onFocusChange);
    this.bar.remove();
    this.tableBar.remove();
  }
}
