import { createEffect, createSignal, createUniqueId, type JSX, onCleanup, Show } from "solid-js";

type InfoTipProps = {
  /** The button's accessible name and the explanation's, e.g. "About frontmatter". */
  label: string;
  children: JSX.Element;
};

/**
 * A small info button that shows a short explanation on click (a toggletip,
 * not a hover tooltip, so it works by touch and keyboard alike). It is a
 * disclosure: the button carries `aria-expanded` and `aria-controls`, and the
 * explanation follows it in reading order as a `note`. Escape (with focus on
 * the button), a press anywhere outside, and focus moving out of it (a Tab
 * into the field it would otherwise cover) close it.
 *
 * The explanation is positioned against the nearest positioned ancestor, so
 * the caller decides where it hangs (RightPane hangs it under its header).
 */
export function InfoTip(props: InfoTipProps) {
  const panelId = `infotip-${createUniqueId()}`;
  const [open, setOpen] = createSignal(false);
  let root: HTMLDivElement | undefined;
  let button: HTMLButtonElement | undefined;

  // Native listener, not Solid's delegated one, so stopping the event here
  // keeps it from the shell's document listener: Escape closes the tip and
  // leaves a narrow screen's drawer open.
  function onKeyDown(e: KeyboardEvent) {
    if (e.key !== "Escape" || !open()) return;
    e.preventDefault();
    e.stopPropagation();
    setOpen(false);
    button?.focus();
  }

  // Close once keyboard focus leaves, so the tip never hides the field the
  // user tabbed into. A null target (a click on the explanation's text, or the
  // window losing focus) is left to the pointerdown check below.
  function onFocusOut(e: FocusEvent) {
    const next = e.relatedTarget;
    if (next instanceof Node && !root?.contains(next)) setOpen(false);
  }

  createEffect(() => {
    if (!open()) return;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && root?.contains(e.target)) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    onCleanup(() => document.removeEventListener("pointerdown", onPointerDown, true));
  });

  return (
    <div ref={root} class="inline-flex" on:keydown={onKeyDown} on:focusout={onFocusOut}>
      <button
        ref={button}
        type="button"
        class="inline-flex p-[5px] -my-[5px] rounded-sm bg-transparent border-none text-fg-tertiary cursor-pointer transition-colors duration-fast ease-superstow hover:text-fg aria-expanded:text-fg-secondary focus-ring"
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
