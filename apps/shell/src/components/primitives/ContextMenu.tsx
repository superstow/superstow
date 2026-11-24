import {
  createEffect,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";

export type ContextMenuItem = {
  label: string;
  /** Optional icon class, e.g. `i-iconoir-edit-pencil`. */
  icon?: string;
  /** A small decorative mark in the icon slot, when an icon class won't do. */
  leading?: JSX.Element;
  /** A small decorative mark at the end of the row (e.g. an access mark). */
  trailing?: JSX.Element;
  /** Render in danger style (red). Useful for delete actions. */
  danger?: boolean;
  /** Disable the item. */
  disabled?: boolean;
  /** When set, the item is a toggle: a check shows in the leading slot when true. */
  checked?: boolean;
  /** A one-line explanation under the label, for choices that need one. It
   *  describes the item to assistive tech rather than joining its name. */
  description?: string;
  onSelect: () => void;
};

type Props = {
  /** Screen-coordinate anchor. The menu's top-left aligns here, moved to fit the window. */
  x: number;
  y: number;
  items: ReadonlyArray<ContextMenuItem>;
  onClose: () => void;
  /** Close after an item is selected. Default true; a multi-select (filter) sets false. */
  closeOnSelect?: boolean;
};

/** The gap kept between the menu and every edge of the window. */
const MENU_MARGIN = 8;

type Point = { x: number; y: number };
type Size = { width: number; height: number };

/**
 * Where a menu of `size` opened at `anchor` sits so all of it is inside a
 * window of `view`, keeping MENU_MARGIN clear of each edge.
 *
 * Vertically it opens down from the click when it fits, up from the click
 * when it fits there instead (as platform menus do), and otherwise sits
 * against the bottom edge. Whichever it picks is then clamped into the
 * window on both edges, so a click point outside the window (one left behind
 * when the window shrinks under an open menu) still yields a menu fully in
 * view. A menu taller than the window pins to the top; the menu's own
 * max-height caps it there and it scrolls. Horizontally it moves left just
 * far enough to stay inside, never past the left margin.
 */
export function fitMenu(anchor: Point, size: Size, view: Size): { left: number; top: number } {
  const m = MENU_MARGIN;
  const bottomLimit = view.height - m;
  let top: number;
  if (anchor.y + size.height <= bottomLimit) top = anchor.y;
  else if (anchor.y - size.height >= m) top = anchor.y - size.height;
  else top = bottomLimit - size.height;
  top = Math.min(top, bottomLimit - size.height);
  const left = Math.min(anchor.x, view.width - m - size.width);
  return { left: Math.max(m, left), top: Math.max(m, top) };
}

/**
 * Lightweight popover menu. Portalled to <body> so it isn't clipped
 * by ancestor `overflow` (the sidebar's scroll container, in our case).
 * Escape and click-outside close it; selecting an item runs onSelect
 * and then closes. Initial focus lands on the first non-disabled item;
 * Arrow keys move focus.
 *
 * No focus-trap-on-tab — the menu is transient and Tab simply moves
 * past it. This matches platform context menus.
 */
export function ContextMenu(props: Props) {
  let containerRef: HTMLDivElement | undefined;
  const menuId = `menu-${createUniqueId()}`;
  const [placed, setPlaced] = createSignal<{ left: number; top: number }>();

  function close() {
    props.onClose();
  }

  function activate(item: ContextMenuItem) {
    if (item.disabled) return;
    item.onSelect();
    if (props.closeOnSelect !== false) close();
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      moveFocus(e.key === "ArrowDown" ? 1 : -1);
    }
  }

  function moveFocus(delta: 1 | -1) {
    if (!containerRef) return;
    const btns = Array.from(
      containerRef.querySelectorAll<HTMLButtonElement>("button:not([disabled])"),
    );
    if (btns.length === 0) return;
    const active = document.activeElement;
    const idx = active instanceof HTMLButtonElement ? btns.indexOf(active) : -1;
    const next = btns[((idx === -1 ? 0 : idx) + delta + btns.length) % btns.length];
    next?.focus();
    // A menu taller than the window scrolls; keep the focused item visible.
    next?.scrollIntoView?.({ block: "nearest" });
  }

  function onPointerDownOutside(e: PointerEvent) {
    if (!containerRef) return;
    if (e.target instanceof Node && !containerRef.contains(e.target)) close();
  }

  // Measure the rendered menu and place it so it fits the window. This runs
  // after the menu is on the page and before the browser paints, and again
  // when the anchor or the items change (a menu left open can be re-aimed or
  // grow) and when the window is resized.
  function place() {
    if (!containerRef) return;
    const r = containerRef.getBoundingClientRect();
    setPlaced(
      fitMenu(
        { x: props.x, y: props.y },
        { width: r.width, height: r.height },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    );
  }

  createEffect(() => {
    void props.items;
    place();
  });

  onMount(() => {
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDownOutside, true);
    window.addEventListener("resize", place);
    // Defer focus to the next microtask so the menu has mounted.
    queueMicrotask(() => {
      const first = containerRef?.querySelector<HTMLButtonElement>("button:not([disabled])");
      first?.focus();
    });
  });

  onCleanup(() => {
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("pointerdown", onPointerDownOutside, true);
    window.removeEventListener("resize", place);
  });

  // Until the menu has been measured it sits at the click point; the
  // measurement lands before the first paint.
  const pos = () => placed() ?? { left: props.x, top: props.y };

  return (
    <Portal>
      <div
        ref={containerRef}
        role="menu"
        aria-orientation="vertical"
        // `w-max` sizes the menu to its content wherever it is placed, so the
        // measurement is not squeezed by a click near the right edge. Both
        // caps keep it inside the window; past the height cap it scrolls.
        // Scrolling clips on both axes, so `p-1` leaves room on every side
        // for an item's focus outline, which sits 4px outside the item.
        class="fixed z-context-menu w-max min-w-[180px] overflow-y-auto rounded-md border border-hairline-1 bg-surface-raised shadow-popover p-1"
        style={{
          left: `${pos().left}px`,
          top: `${pos().top}px`,
          "max-height": `calc(100dvh - ${2 * MENU_MARGIN}px)`,
          "max-width": `calc(100dvw - ${2 * MENU_MARGIN}px)`,
        }}
        data-testid="context-menu"
      >
        <For each={props.items}>
          {(item, index) => (
            // biome-ignore lint/a11y/useAriaPropsSupportedByRole: the role is menuitemradio whenever aria-checked is set; the rule cannot see a computed role
            <button
              type="button"
              // A checkable item is one of a set of choices; say which is current.
              role={item.checked !== undefined ? "menuitemradio" : "menuitem"}
              aria-checked={item.checked !== undefined ? item.checked : undefined}
              aria-describedby={item.description ? `${menuId}-desc-${index()}` : undefined}
              disabled={item.disabled}
              onClick={() => activate(item)}
              class="flex items-center gap-2 w-full px-3 py-1.5 font-sans text-caption text-left rounded-sm transition-colors duration-fast ease-superstow disabled:opacity-50 disabled:cursor-not-allowed enabled:hover:bg-accent-soft focus:outline-none focus:bg-accent-soft focus-ring"
              classList={{
                "text-danger": !!item.danger,
                "text-fg": !item.danger,
              }}
            >
              {item.checked !== undefined ? (
                <span
                  aria-hidden="true"
                  class={`icon-sm ${item.checked ? "i-iconoir-check" : ""}`}
                />
              ) : item.leading ? (
                <span aria-hidden="true" class="icon-sm inline-flex items-center justify-center">
                  {item.leading}
                </span>
              ) : item.icon ? (
                <span aria-hidden="true" class={`${item.icon} icon-sm`} />
              ) : (
                <span aria-hidden="true" class="icon-sm" />
              )}
              {item.description ? (
                <span class="flex flex-col min-w-0 max-w-[280px]">
                  <span class="truncate">{item.label}</span>
                  {/* Hidden from the name, still read as the description:
                      aria-describedby resolves hidden text. */}
                  <span
                    id={`${menuId}-desc-${index()}`}
                    aria-hidden="true"
                    class="text-[11.5px] leading-snug text-fg-tertiary whitespace-normal"
                  >
                    {item.description}
                  </span>
                </span>
              ) : (
                <span class="truncate">{item.label}</span>
              )}
              <Show when={item.trailing}>
                <span aria-hidden="true" class="ml-auto pl-3 inline-flex items-center">
                  {item.trailing}
                </span>
              </Show>
            </button>
          )}
        </For>
      </div>
    </Portal>
  );
}
