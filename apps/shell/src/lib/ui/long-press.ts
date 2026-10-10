/**
 * Press and hold on a touch screen opens the same context menu a right-click
 * does. iOS Safari never fires `contextmenu`, so without this a phone has no
 * way to reach a row's menu (sharing, moving, deleting).
 *
 * It dispatches a `contextmenu` event on the element, so every existing
 * handler works unchanged. Where the browser fires its own on a long press
 * (Android), that one arrives first and this stands down, so the menu never
 * opens twice. The tap that ends a long press does not also click.
 */

const HOLD_MS = 550;
/** A finger that moves this far is scrolling, not holding. */
const SLOP_PX = 10;

export function attachLongPress(el: HTMLElement): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startX = 0;
  let startY = 0;
  let fired = false;

  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  el.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;
    cancel();
    fired = false;
    startX = e.clientX;
    startY = e.clientY;
    timer = setTimeout(() => {
      timer = undefined;
      fired = true;
      el.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: startX,
          clientY: startY,
        }),
      );
    }, HOLD_MS);
  });
  el.addEventListener("pointermove", (e) => {
    if (timer && Math.hypot(e.clientX - startX, e.clientY - startY) > SLOP_PX) cancel();
  });
  el.addEventListener("pointerup", cancel);
  el.addEventListener("pointercancel", cancel);
  // The browser's own long-press menu came first: let it be the only one.
  el.addEventListener("contextmenu", (e) => {
    if (e.isTrusted) cancel();
  });
  el.addEventListener(
    "click",
    (e) => {
      if (!fired) return;
      fired = false;
      e.preventDefault();
      e.stopImmediatePropagation();
    },
    { capture: true },
  );
}
