/**
 * Keep the screen on while long work runs in this tab.
 *
 * A screen that sleeps mid-import suspends the tab, and the network is often
 * down for a moment when it wakes. The browser drops the lock whenever the tab
 * is hidden, so it is asked for again each time the tab is shown. Where the
 * browser has no wake lock, or refuses one (low battery, a policy), nothing
 * happens: the work runs as it would have.
 */

type Sentinel = { readonly released?: boolean; release(): Promise<void> };
type WakeLockApi = { request(type: "screen"): Promise<Sentinel> };

/** Hold a screen wake lock until the returned function is called. */
export function holdScreenAwake(): () => void {
  const api =
    typeof navigator === "undefined"
      ? undefined
      : (navigator as Navigator & { wakeLock?: WakeLockApi }).wakeLock;
  if (!api || typeof document === "undefined") return () => {};

  let holding = true;
  let sentinel: Sentinel | null = null;
  const letGo = (s: Sentinel | null) => void s?.release().catch(() => undefined);

  const acquire = () => {
    api.request("screen").then(
      (s) => {
        if (!holding) return letGo(s);
        letGo(sentinel);
        sentinel = s;
      },
      () => undefined, // refused: carry on without it
    );
  };
  const onVisible = () => {
    if (!holding || document.visibilityState !== "visible") return;
    if (sentinel === null || sentinel.released !== false) acquire();
  };

  acquire();
  document.addEventListener("visibilitychange", onVisible);
  return () => {
    if (!holding) return;
    holding = false;
    document.removeEventListener("visibilitychange", onVisible);
    letGo(sentinel);
    sentinel = null;
  };
}
