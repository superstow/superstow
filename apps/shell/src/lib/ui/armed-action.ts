import { createSignal, onCleanup } from "solid-js";
import { ApiErrorResponse } from "@/lib/api/errors";

/** How long a first click stays armed before it quietly disarms. */
export const ARMED_TIMEOUT_MS = 5000;

/**
 * A destructive action on one row of a list that needs a second click to
 * happen: the first click arms that row (its button reads "Confirm"), the
 * second runs `action`. Arming another row disarms the first; leaving it
 * alone disarms it after a few seconds.
 *
 * One place for the timing, the pending state and the error message, so
 * every list that revokes or deletes behaves the same way.
 */
export function createArmedAction(action: (id: string) => Promise<void>, failure: string) {
  const [armedId, setArmedId] = createSignal<string | null>(null);
  const [pendingId, setPendingId] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  onCleanup(clear);

  async function run(id: string) {
    clear();
    setArmedId(null);
    setPendingId(id);
    setError(null);
    try {
      await action(id);
    } catch (err) {
      setError(err instanceof ApiErrorResponse || err instanceof Error ? err.message : failure);
    } finally {
      setPendingId(null);
    }
  }

  /** Arm `id`, or run the action if it is already armed. */
  function click(id: string) {
    if (armedId() === id) {
      void run(id);
      return;
    }
    clear();
    setArmedId(id);
    timer = setTimeout(() => setArmedId(null), ARMED_TIMEOUT_MS);
  }

  /**
   * Stand down without running: Escape, or the pointer or focus moving away.
   * Only `id` is disarmed, so leaving one button never disarms another.
   */
  function disarm(id: string) {
    if (armedId() !== id) return;
    clear();
    setArmedId(null);
  }

  return { armedId, pendingId, error, click, disarm };
}
