import { onCleanup } from "solid-js";

/**
 * How a popover (a menu, a dropdown list, a tip, the notices panel) closes
 * when the person turns away from it. Each helper listens on the document
 * from the moment it is called until its owner goes, so call it from
 * `onMount` for a popover that lives as long as its component, or from an
 * effect that runs while it is open.
 */

/**
 * Dismiss on a press anywhere outside `inside()`: the popover and whatever
 * opened it, so pressing the trigger is left to toggle it. An element not
 * rendered yet counts as nothing. Heard in the capture phase, before anything
 * under the press can stop it on the way.
 */
export function dismissOnPressOutside(
  inside: () => ReadonlyArray<Node | undefined>,
  dismiss: () => void,
): void {
  const onPointerDown = (e: Event) => {
    const target = e.target;
    if (!(target instanceof Node)) return;
    if (inside().some((node) => node?.contains(target))) return;
    dismiss();
  };
  document.addEventListener("pointerdown", onPointerDown, true);
  onCleanup(() => document.removeEventListener("pointerdown", onPointerDown, true));
}

/**
 * Dismiss on Escape wherever focus is. The key's default is cancelled; it
 * still reaches the page's own Escape handling, as it did before the popover
 * opened. A popover that must keep Escape to itself (one inside a drawer that
 * Escape also closes) listens for it on its own.
 */
export function dismissOnEscape(dismiss: () => void): void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    dismiss();
  };
  document.addEventListener("keydown", onKeyDown);
  onCleanup(() => document.removeEventListener("keydown", onKeyDown));
}
