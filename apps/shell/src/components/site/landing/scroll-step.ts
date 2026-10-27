import { onCleanup, onMount } from "solid-js";

/**
 * Report which of `sections` is crossing the middle of the viewport, by its
 * `data-step` (a number, -1 for the hero). One IntersectionObserver over a
 * thin band at mid-height: no scroll listeners, and nothing runs while the
 * page is still.
 */
export function observeScrollStep(
  sections: () => ReadonlyArray<HTMLElement>,
  onStep: (step: number) => void,
): void {
  onMount(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const step = Number((entry.target as HTMLElement).dataset.step);
          if (Number.isFinite(step)) onStep(step);
        }
      },
      { rootMargin: "-45% 0px -45% 0px" },
    );
    for (const el of sections()) observer.observe(el);
    onCleanup(() => observer.disconnect());
  });
}

/**
 * True once `el` has come within a screen of the viewport, and from then on.
 * Lets a heavy part of the page mount only when someone is about to see it;
 * an element hidden by CSS (display: none) never comes near, so never mounts.
 */
export function observeNear(el: () => HTMLElement | undefined, onNear: () => void): void {
  onMount(() => {
    const target = el();
    if (!target) return;
    if (typeof IntersectionObserver === "undefined") {
      onNear();
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect();
          onNear();
        }
      },
      { rootMargin: "100% 0px" },
    );
    observer.observe(target);
    onCleanup(() => observer.disconnect());
  });
}
