import { type Accessor, createEffect, createMemo, onCleanup } from "solid-js";

/** Calls `run` each time the person comes back to this page while `active`:
 *  for news of what they did elsewhere, which no event brings. */
export function onPageReturn(active: Accessor<boolean>, run: () => void): void {
  const listening = createMemo(active);
  createEffect(() => {
    if (!listening()) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") run();
    };
    document.addEventListener("visibilitychange", onVisible);
    onCleanup(() => document.removeEventListener("visibilitychange", onVisible));
  });
}
