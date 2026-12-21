import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { dismissOnPressOutside } from "@/lib/ui/dismiss";

/** An option is either a bare string (value == label) or a {value,label} pair. */
export type SelectOption = string | { readonly value: string; readonly label: string };

type Props = {
  value: string;
  options: ReadonlyArray<SelectOption>;
  onChange: (value: string) => void;
  /** Extra classes for the trigger (width, font, and so on). */
  class?: string;
  "aria-label"?: string;
  "data-testid"?: string;
};

export function optionValue(opt: SelectOption): string {
  return typeof opt === "string" ? opt : opt.value;
}

export function optionLabel(opt: SelectOption): string {
  const label = typeof opt === "string" ? opt : opt.label;
  return label === "" ? "—" : label;
}

/** Kept clear of the window's edges, in pixels. */
const EDGE = 8;
/** Between the trigger and the list. */
const GAP = 4;
/** No list is taller than this share of the window. */
const MAX_HEIGHT_SHARE = 0.4;
/** About one option's height, and the list's own padding and border. */
const ROW_PX = 32;
const LIST_PAD_PX = 10;

type Placement = {
  readonly left: number;
  readonly maxWidth: number;
  readonly maxHeight: number;
} & ({ readonly top: number } | { readonly bottom: number });

/**
 * A dropdown that is actually ours.
 *
 * This was a native `<select>` with `appearance-none`, which styles the closed
 * control and nothing else: the list a native select opens is drawn by the
 * platform, outside the document, where no CSS reaches it, so a dark app
 * could open a white list with a blue highlight no matter what the page said.
 *
 * So the list is a real element now, portalled and positioned under the
 * trigger. That is the only way to theme it, and it brings the usual
 * obligations of rebuilding a native control: the keyboard contract and the
 * ARIA roles are implemented here rather than inherited.
 */
export function Select(props: Props) {
  const [open, setOpen] = createSignal(false);
  const [rect, setRect] = createSignal<DOMRect | null>(null);
  let triggerRef: HTMLButtonElement | undefined;
  let listRef: HTMLDivElement | undefined;

  const currentLabel = () => {
    const found = props.options.find((o) => optionValue(o) === props.value);
    // A value with no matching option is shown verbatim rather than silently
    // rendering as the first entry, which would misreport what is stored.
    return found ? optionLabel(found) : props.value;
  };

  /** Where the list sits, kept inside the window on both axes. */
  function position(r: DOMRect): Placement {
    const vw = typeof window === "undefined" ? 1024 : window.innerWidth;
    const vh = typeof window === "undefined" ? 768 : window.innerHeight;
    // Never narrower than the trigger, never wider than the room left of the
    // window edge. Anchored right instead when that room is too small to be
    // usable -- a list pinned to the left edge of a right-hand drawer would be
    // mostly off-screen.
    const room = vw - r.left - EDGE;
    const wanted = Math.max(r.width, 220);
    const left = room >= wanted ? r.left : Math.max(EDGE, vw - EDGE - wanted);
    // Below the trigger, unless the list would not fit there and there is
    // more room above, as near the foot of a page. Either way no taller than
    // the room it has, and it scrolls past that.
    const cap = vh * MAX_HEIGHT_SHARE;
    const below = vh - r.bottom - GAP - EDGE;
    const above = r.top - GAP - EDGE;
    const tall = Math.min(cap, props.options.length * ROW_PX + LIST_PAD_PX);
    const up = below < tall && above > below;
    return {
      left,
      maxWidth: vw - left - EDGE,
      ...(up
        ? { bottom: vh - r.top + GAP, maxHeight: Math.max(0, Math.min(cap, above)) }
        : { top: r.bottom + GAP, maxHeight: Math.max(0, Math.min(cap, below)) }),
    };
  }

  function openList() {
    setRect(triggerRef?.getBoundingClientRect() ?? null);
    setOpen(true);
  }

  function close(focusTrigger = true) {
    setOpen(false);
    if (focusTrigger) triggerRef?.focus();
  }

  function choose(index: number) {
    const opt = props.options[index];
    if (!opt) return;
    props.onChange(optionValue(opt));
    close();
  }

  function onTriggerKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openList();
    }
  }

  function moveFocus(delta: 1 | -1 | "first" | "last") {
    const btns = Array.from(listRef?.querySelectorAll<HTMLButtonElement>("button") ?? []);
    if (btns.length === 0) return;
    if (delta === "first") return btns[0]?.focus();
    if (delta === "last") return btns[btns.length - 1]?.focus();
    const active = document.activeElement;
    const idx = active instanceof HTMLButtonElement ? btns.indexOf(active) : -1;
    const next = Math.min(Math.max((idx === -1 ? 0 : idx) + delta, 0), btns.length - 1);
    btns[next]?.focus();
  }

  function onListKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      close();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      moveFocus(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveFocus(-1);
    } else if (e.key === "Home") {
      e.preventDefault();
      moveFocus("first");
    } else if (e.key === "End") {
      e.preventDefault();
      moveFocus("last");
    }
    // Enter and Space activate the focused button natively.
  }

  // A dropdown anchored to an element that has scrolled away is worse than
  // one that simply closed.
  function onWindowResize() {
    close(false);
  }

  onMount(() => {
    dismissOnPressOutside(
      () => [listRef, triggerRef],
      () => close(false),
    );
    window.addEventListener("resize", onWindowResize);
  });
  onCleanup(() => {
    window.removeEventListener("resize", onWindowResize);
  });

  return (
    <div class="relative">
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-expanded={open()}
        aria-haspopup="listbox"
        aria-label={props["aria-label"]}
        data-testid={props["data-testid"]}
        onClick={() => (open() ? close() : openList())}
        onKeyDown={onTriggerKeyDown}
        class={`w-full flex items-center justify-between gap-2 bg-surface-2 text-fg-secondary h-9 pl-2 pr-2 outline-none focus-ring cursor-pointer transition-colors duration-fast ease-superstow border border-hairline-2 rounded-sm hover:border-hairline-1 focus:border-accent-ink ${props.class ?? ""}`}
      >
        <span class="truncate">{currentLabel()}</span>
        <span
          class="i-iconoir-nav-arrow-down w-[11px] h-[11px] text-fg-tertiary shrink-0"
          aria-hidden="true"
        />
      </button>

      <Show when={open() && rect()}>
        {(r) => (
          <Portal>
            {/* Buttons, not `li role="option"`. A listbox whose options are
                non-interactive elements with an interactive role bolted on is
                one the keyboard cannot reach; real buttons are focusable and
                activate on Enter and Space for free, which is also the pattern
                the context menu already uses. Arrow keys move focus between
                them. */}
            <div
              role="listbox"
              aria-label={props["aria-label"]}
              ref={(el) => {
                listRef = el;
                queueMicrotask(() => {
                  const target =
                    el.querySelector<HTMLButtonElement>('[aria-selected="true"]') ??
                    el.querySelector<HTMLButtonElement>("button");
                  target?.focus();
                });
              }}
              onKeyDown={onListKeyDown}
              data-testid={props["data-testid"] ? `${props["data-testid"]}-list` : undefined}
              /* Scrolls on BOTH axes, and is bounded by the window on both.
                 A ref field lists note paths, which are as long as the user's
                 folders are deep: with only a min-width the list grew to its
                 longest entry and ran off the screen, taking the entries with
                 it. Capping the width and scrolling is better than truncating,
                 because the tail of a path is the part that identifies it. */
              class="fixed z-context-menu p-1 rounded-md border border-hairline-1 bg-surface-raised shadow-popover overflow-auto outline-none"
              style={(() => {
                const at = position(r());
                return {
                  left: `${at.left}px`,
                  ...("top" in at ? { top: `${at.top}px` } : { bottom: `${at.bottom}px` }),
                  "min-width": `${r().width}px`,
                  "max-width": `${at.maxWidth}px`,
                  "max-height": `${at.maxHeight}px`,
                };
              })()}
            >
              {/* `w-max` lets the rows exceed the box so it can scroll;
                  `min-w-full` keeps every row's highlight spanning the full
                  scrolled width rather than stopping at the label. */}
              <div class="w-max min-w-full">
                <For each={props.options}>
                  {(opt, i) => (
                    <button
                      type="button"
                      role="option"
                      aria-selected={optionValue(opt) === props.value}
                      data-index={i()}
                      onClick={() => choose(i())}
                      class="w-full text-left px-2 py-1.5 font-mono text-[12.5px] rounded-sm cursor-pointer flex items-center justify-between gap-3 bg-transparent border-none text-fg-secondary hover:bg-ink-08 hover:text-fg focus:bg-ink-08 focus:text-fg outline-none whitespace-nowrap"
                    >
                      <span>{optionLabel(opt)}</span>
                      <Show when={optionValue(opt) === props.value}>
                        <span
                          class="i-iconoir-check w-[12px] h-[12px] shrink-0"
                          aria-hidden="true"
                        />
                      </Show>
                    </button>
                  )}
                </For>
              </div>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
}
