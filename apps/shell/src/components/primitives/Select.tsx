import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";

/** An option is either a bare string (value == label) or a {value,label} pair. */
export type SelectOption = string | { readonly value: string; readonly label: string };

type Props = {
  id?: string;
  value: string;
  options: ReadonlyArray<SelectOption>;
  onChange: (value: string) => void;
  disabled?: boolean;
  /** De-bordered: label+value, hairline on focus only. */
  bare?: boolean;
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

/**
 * A dropdown that is actually ours.
 *
 * This was a native `<select>` with `appearance-none`, which styles the closed
 * control and nothing else: the list a native select opens is drawn by the
 * platform, outside the document, where no CSS reaches it. On WebKitGTK that
 * is a GTK menu following the desktop's GTK theme, so a dark app opened a
 * white list with a blue highlight no matter what the page said. `color-scheme`
 * does not reach it either -- it changes how the engine paints controls, not
 * what GTK draws.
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

  const _selectedIndex = () => props.options.findIndex((o) => optionValue(o) === props.value);
  const currentLabel = () => {
    const found = props.options.find((o) => optionValue(o) === props.value);
    // A value with no matching option is shown verbatim rather than silently
    // rendering as the first entry, which would misreport what is stored.
    return found ? optionLabel(found) : props.value;
  };

  function openList() {
    if (props.disabled) return;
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

  function onPointerDownOutside(e: PointerEvent) {
    if (!(e.target instanceof Node)) return;
    if (listRef?.contains(e.target) || triggerRef?.contains(e.target)) return;
    close(false);
  }

  onMount(() => {
    document.addEventListener("pointerdown", onPointerDownOutside, true);
    // A dropdown anchored to an element that has scrolled away is worse than
    // one that simply closed.
    window.addEventListener("resize", () => close(false));
  });
  onCleanup(() => document.removeEventListener("pointerdown", onPointerDownOutside, true));

  const border = () =>
    props.bare
      ? "border-0 border-b border-hairline-3 focus:border-hairline-1"
      : "border border-hairline-2 rounded-sm hover:border-hairline-1 focus:border-accent";

  return (
    <div class="relative">
      <button
        ref={triggerRef}
        id={props.id}
        type="button"
        role="combobox"
        aria-expanded={open()}
        aria-haspopup="listbox"
        aria-label={props["aria-label"]}
        disabled={props.disabled}
        data-testid={props["data-testid"]}
        onClick={() => (open() ? close() : openList())}
        onKeyDown={onTriggerKeyDown}
        class={`w-full flex items-center justify-between gap-2 bg-surface-2 text-fg-secondary h-9 pl-2 pr-2 outline-none focus-ring cursor-pointer transition-colors duration-fast ease-remstow disabled:opacity-40 disabled:cursor-not-allowed ${border()} ${props.class ?? ""}`}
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
              class="fixed z-context-menu p-1 rounded-md border border-hairline-1 bg-surface-raised shadow-popover max-h-[40vh] overflow-y-auto outline-none"
              style={{
                left: `${r().left}px`,
                top: `${Math.min(r().bottom + 4, window.innerHeight - 8)}px`,
                "min-width": `${r().width}px`,
              }}
            >
              <For each={props.options}>
                {(opt, i) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={optionValue(opt) === props.value}
                    data-index={i()}
                    onClick={() => choose(i())}
                    class="w-full text-left px-2 py-1.5 font-mono text-[12.5px] rounded-sm cursor-pointer flex items-center justify-between gap-2 bg-transparent border-none text-fg-secondary hover:bg-ink-08 hover:text-fg focus:bg-ink-08 focus:text-fg outline-none"
                  >
                    <span class="truncate">{optionLabel(opt)}</span>
                    <Show when={optionValue(opt) === props.value}>
                      <span class="i-iconoir-check w-[12px] h-[12px] shrink-0" aria-hidden="true" />
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </Portal>
        )}
      </Show>
    </div>
  );
}
