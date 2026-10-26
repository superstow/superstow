import { type Command, type EditorState, Plugin, PluginKey } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { schema } from "./schema";

/** One thing the "/" menu can turn the current line into, or insert. */
export type SlashItem = {
  readonly id: string;
  readonly label: string;
  /** An iconoir class. */
  readonly icon: string;
  /** Extra words it answers to, space separated. */
  readonly keywords: string;
  readonly run: Command;
};

/** The "/" and the words typed after it, before the cursor. */
export type SlashMatch = { readonly from: number; readonly to: number; readonly query: string };

/**
 * A "/" at the start of a paragraph or after a space, followed by up to 24
 * letters or digits and nothing else, ending at the cursor. No spaces: in
 * "this and / or", the "/" is prose. Not in code blocks or tables: a slash is
 * ordinary text there.
 */
const TRIGGER = /(?:^|\s)\/([\p{L}\p{N}]{0,24})$/u;

export function slashMatch(state: EditorState): SlashMatch | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if ($from.parent.type !== schema.nodes.paragraph) return null;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type === schema.nodes.table) return null;
  }
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "￼");
  const m = TRIGGER.exec(before);
  if (!m) return null;
  const query = m[1] ?? "";
  return { from: $from.pos - query.length - 1, to: $from.pos, query };
}

/** Items whose label starts with the query, then any with another word
 *  (in the label or keywords) that starts with it. */
export function filterSlashItems(
  items: ReadonlyArray<SlashItem>,
  query: string,
): ReadonlyArray<SlashItem> {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  const starts = items.filter((i) => i.label.toLowerCase().startsWith(q));
  const words = items.filter(
    (i) =>
      !starts.includes(i) &&
      `${i.label} ${i.keywords}`
        .toLowerCase()
        .split(/[\s-]+/)
        .some((w) => w.startsWith(q)),
  );
  return [...starts, ...words];
}

type SlashState = {
  /** The highlighted item. */
  readonly index: number;
  /** The "/" Escape dismissed; the menu stays shut for it. */
  readonly dismissedAt: number | null;
  /** Where the current "/" starts and what follows it: a change of either
   *  resets the highlight to the first match. */
  readonly at: number | null;
  readonly query: string | null;
};

type SlashMeta = { readonly index: number } | { readonly dismiss: number };

export const slashKey = new PluginKey<SlashState>("slash-menu");

/** The open menu's match and items, or null when it is shut. */
export function openSlash(
  state: EditorState,
  items: ReadonlyArray<SlashItem>,
): { match: SlashMatch; items: ReadonlyArray<SlashItem>; index: number } | null {
  const match = slashMatch(state);
  const s = slashKey.getState(state);
  if (!match || !s || s.dismissedAt === match.from) return null;
  const shown = filterSlashItems(items, match.query);
  if (shown.length === 0) return null;
  return { match, items: shown, index: Math.min(s.index, shown.length - 1) };
}

/** Replace the "/query" with the chosen item. */
function choose(view: EditorView, match: SlashMatch, item: SlashItem) {
  view.dispatch(view.state.tr.delete(match.from, match.to));
  item.run(view.state, view.dispatch, view);
  view.focus();
}

const MENU_ID = "pm-slash-menu";

/**
 * Typing "/" opens a menu at the cursor of blocks to turn the line into, or
 * insert: headings, lists, a quote, code, a table, a divider. Typing more
 * filters it; Up and Down move, Enter or Tab picks, Escape closes it for this
 * "/". The editor stays focused throughout and points at the highlighted
 * option, so a screen reader follows along.
 */
export function slashMenuPlugin(items: ReadonlyArray<SlashItem>): Plugin<SlashState> {
  return new Plugin<SlashState>({
    key: slashKey,
    state: {
      init: () => ({ index: 0, dismissedAt: null, at: null, query: null }),
      apply(tr, prev, _old, next) {
        const meta = tr.getMeta(slashKey) as SlashMeta | undefined;
        if (meta && "dismiss" in meta) return { ...prev, dismissedAt: meta.dismiss };
        if (meta && "index" in meta) return { ...prev, index: meta.index };
        const match = slashMatch(next);
        const at = match?.from ?? null;
        const query = match?.query ?? null;
        if (at === prev.at && query === prev.query) return prev;
        return { index: 0, dismissedAt: prev.dismissedAt === at ? at : null, at, query };
      },
    },
    props: {
      handleKeyDown(view, event) {
        const open = openSlash(view.state, items);
        if (!open) return false;
        const n = open.items.length;
        const move = (index: number) => {
          view.dispatch(view.state.tr.setMeta(slashKey, { index }));
          return true;
        };
        switch (event.key) {
          case "ArrowDown":
            return move((open.index + 1) % n);
          case "ArrowUp":
            return move((open.index - 1 + n) % n);
          case "Enter":
          case "Tab": {
            const item = open.items[open.index];
            if (item) choose(view, open.match, item);
            return true;
          }
          case "Escape":
            view.dispatch(view.state.tr.setMeta(slashKey, { dismiss: open.match.from }));
            return true;
          default:
            return false;
        }
      },
      attributes(state): Record<string, string> {
        const open = openSlash(state, items);
        if (!open) return {};
        return {
          "aria-autocomplete": "list",
          "aria-controls": MENU_ID,
          "aria-activedescendant": `${MENU_ID}-${open.items[open.index]?.id ?? ""}`,
        };
      },
    },
    view(view) {
      return new SlashMenuView(view, items);
    },
  });
}

/** The menu itself: plain DOM inside the editor's container, like the block
 *  toolbar, placed under the "/". */
class SlashMenuView {
  private readonly el: HTMLDivElement;

  constructor(
    private readonly view: EditorView,
    private readonly items: ReadonlyArray<SlashItem>,
  ) {
    this.el = document.createElement("div");
    this.el.className = "pm-slash-menu";
    this.el.id = MENU_ID;
    this.el.setAttribute("role", "listbox");
    this.el.setAttribute("aria-label", "Insert a block");
    this.el.hidden = true;
    // Keep the editor's focus (and so the menu) through a click.
    this.el.addEventListener("mousedown", (e) => e.preventDefault());
    view.dom.parentElement?.append(this.el);
    this.update();
  }

  update() {
    const open = openSlash(this.view.state, this.items);
    // The editor's container, which is positioned; the menu lives in it.
    const host = this.view.dom.parentElement;
    if (!open || !host) {
      this.el.hidden = true;
      return;
    }
    this.el.replaceChildren(
      ...open.items.map((item, i) => {
        const option = document.createElement("div");
        option.className = "pm-slash-menu__item";
        option.id = `${MENU_ID}-${item.id}`;
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", String(i === open.index));
        const icon = document.createElement("span");
        icon.className = `${item.icon} icon-sm`;
        icon.setAttribute("aria-hidden", "true");
        option.append(icon, item.label);
        option.addEventListener("click", () => choose(this.view, open.match, item));
        return option;
      }),
    );
    const at = this.view.coordsAtPos(open.match.from);
    const box = host.getBoundingClientRect();
    this.el.hidden = false;
    this.el.style.left = `${at.left - box.left}px`;
    this.el.style.top = `${at.bottom - box.top + 6}px`;
    this.el.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }

  destroy() {
    this.el.remove();
  }
}
