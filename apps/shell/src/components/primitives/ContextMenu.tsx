import { createUniqueId, For, type JSX, onCleanup, onMount, Show } from "solid-js";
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
  /** Screen-coordinate anchor. The menu's top-left aligns here, clamped to viewport. */
  x: number;
  y: number;
  items: ReadonlyArray<ContextMenuItem>;
  onClose: () => void;
  /** Close after an item is selected. Default true; a multi-select (filter) sets false. */
  closeOnSelect?: boolean;
};

const MENU_MIN_WIDTH = 180;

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
  }

  function onPointerDownOutside(e: PointerEvent) {
    if (!containerRef) return;
    if (e.target instanceof Node && !containerRef.contains(e.target)) close();
  }

  onMount(() => {
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDownOutside, true);
    // Defer focus to the next microtask so the menu has mounted.
    queueMicrotask(() => {
      const first = containerRef?.querySelector<HTMLButtonElement>("button:not([disabled])");
      first?.focus();
    });
  });

  onCleanup(() => {
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("pointerdown", onPointerDownOutside, true);
  });

  // Clamp position so the menu stays inside the viewport.
  function pos(): { left: string; top: string } {
    if (typeof window === "undefined") return { left: `${props.x}px`, top: `${props.y}px` };
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const estW = MENU_MIN_WIDTH;
    const rowH = props.items.some((i) => i.description) ? 52 : 40;
    const estH = Math.min(rowH * props.items.length + 8, 360);
    const left = Math.min(props.x, vw - estW - 8);
    const top = Math.min(props.y, vh - estH - 8);
    return { left: `${Math.max(8, left)}px`, top: `${Math.max(8, top)}px` };
  }

  return (
    <Portal>
      <div
        ref={containerRef}
        role="menu"
        aria-orientation="vertical"
        class="fixed z-context-menu min-w-[180px] rounded-md border border-hairline-1 bg-surface-raised shadow-popover py-1"
        style={pos()}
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
