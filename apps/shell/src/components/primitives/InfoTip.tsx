import { createEffect, createSignal, createUniqueId, type JSX, onCleanup, Show } from "solid-js";
import { isDialogOpen } from "@/lib/keyboard/registry";

type InfoTipProps = {
  /** The button's accessible name and the explanation's, e.g. "About frontmatter". */
  label: string;
  /** True while whatever holds the tip is hidden (a closed drawer); closes it. */
  hostHidden?: boolean;
  children: JSX.Element;
};

/**
 * A small info button that shows a short explanation on click (a toggletip,
 * not a hover tooltip, so it works by touch and keyboard alike). It is a
 * disclosure: the button carries `aria-expanded` and `aria-controls`, and the
 * explanation follows it in reading order as a `note`. Escape (wherever focus
 * is), a press anywhere outside, focus moving out of it (a Tab into the field
 * it would otherwise cover) and its host being hidden close it.
 *
 * The explanation is positioned against the nearest positioned ancestor, so
 * the caller decides where it hangs (RightPane hangs it under its header).
 */
export function InfoTip(props: InfoTipProps) {
  const panelId = `infotip-${createUniqueId()}`;
  const [open, setOpen] = createSignal(false);
  let root: HTMLDivElement | undefined;
  let button: HTMLButtonElement | undefined;

  // Escape closes the open tip wherever focus is: a click on the
  // explanation's text leaves focus on the body, outside the tip. The window
  // capture listener runs before any other key handler and stops the event,
  // so this Escape closes only the tip and leaves a narrow screen's drawer
  // (which the shell closes on Escape) open. A dialog above the tip keeps
  // its own Escape. Focus returns to the button unless it is somewhere else
  // on purpose.
  function onKeyDown(e: KeyboardEvent) {
    if (e.key !== "Escape" || isDialogOpen()) return;
    e.preventDefault();
    e.stopPropagation();
    setOpen(false);
    const active = document.activeElement;
    if (!active || active === document.body || root?.contains(active)) button?.focus();
  }

  // Close once keyboard focus leaves, so the tip never hides the field the
  // user tabbed into. A null target (a click on the explanation's text, or the
  // window losing focus) is left to the pointerdown check below.
  function onFocusOut(e: FocusEvent) {
    const next = e.relatedTarget;
    if (next instanceof Node && !root?.contains(next)) setOpen(false);
  }

  createEffect(() => {
    if (props.hostHidden) setOpen(false);
  });

  createEffect(() => {
    if (!open()) return;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && root?.contains(e.target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    });
  });

  return (
    <div ref={root} class="inline-flex" on:focusout={onFocusOut}>
      <button
        ref={button}
        type="button"
        class="inline-flex p-[5px] -my-px rounded-sm bg-transparent border-none text-fg-tertiary cursor-pointer transition-colors duration-fast ease-superstow hover:text-fg aria-expanded:text-fg-secondary focus-ring"
        aria-label={props.label}
        aria-expanded={open()}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        <span class="i-iconoir-info-circle icon-sm" aria-hidden="true" />
      </button>
      <Show when={open()}>
        <div
          id={panelId}
          role="note"
          aria-label={props.label}
          class="absolute left-3 right-3 top-full z-10 rounded-md border border-hairline-1 bg-surface-raised shadow-popover px-3 py-2.5 font-sans text-caption leading-relaxed text-fg-secondary flex flex-col gap-2"
        >
          {props.children}
        </div>
      </Show>
    </div>
  );
}
