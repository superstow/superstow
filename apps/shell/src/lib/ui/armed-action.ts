import { createEffect, createSignal, onCleanup } from "solid-js";
import { errorText } from "@/lib/api/errors";
import { isDialogOpen } from "@/lib/keyboard/registry";

/** How long a first click stays armed before it quietly disarms: long enough
 *  to read what the button now says and press it again on purpose. */
export const ARMED_TIMEOUT_MS = 10_000;

/** What `createArmedAction` hands its caller. */
export type ArmedAction<T> = {
  readonly armedId: () => string | null;
  readonly pendingId: () => string | null;
  readonly error: () => string | null;
  /** What `hold` took when the armed row armed; undefined while none is. */
  readonly held: () => T | undefined;
  readonly click: (id: string) => void;
  readonly disarm: (id: string) => void;
};

/**
 * A destructive action on one row of a list that needs a second click to
 * happen: the first click arms that row (its button reads "Confirm"), the
 * second runs `action`. Arming another row disarms the first; leaving it
 * alone disarms it after a few seconds, and Escape anywhere on the page
 * disarms it at once, unless a dialog is open. Nothing arms or runs while an
 * action is pending.
 *
 * With `hold`, what the action will take is read when the row arms and handed
 * to the action as it was, so a button can say what goes and that is what goes:
 * something that turns up while it is armed is not swept in with it.
 *
 * One place for the timing, the pending state and the error message, so
 * every list that revokes or deletes behaves the same way.
 */
export function createArmedAction(
  action: (id: string) => Promise<void>,
  failure: string,
): ArmedAction<undefined>;
export function createArmedAction<T>(
  action: (id: string, held: T) => Promise<void>,
  failure: string,
  hold: (id: string) => T,
): ArmedAction<T>;
export function createArmedAction<T>(
  action: (id: string, held?: T) => Promise<void>,
  failure: string,
  hold?: (id: string) => T,
): ArmedAction<T> {
  const [armed, setArmed] = createSignal<{ readonly id: string; readonly held?: T } | null>(null);
  const [pendingId, setPendingId] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const armedId = () => armed()?.id ?? null;

  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  onCleanup(clear);

  // Escape disarms wherever focus is: Safari does not focus a clicked button,
  // so a listener on the button alone would not hear it. The capture listener
  // runs before the page's own Escape (which closes a narrow screen's drawer)
  // and stops the event there. A dialog above keeps its own Escape.
  createEffect(() => {
    const id = armedId();
    if (id === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isDialogOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      disarm(id);
    };
    document.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => document.removeEventListener("keydown", onKeyDown, true));
  });

  async function run(id: string, held: T | undefined) {
    clear();
    setArmed(null);
    setPendingId(id);
    setError(null);
    try {
      await (hold ? action(id, held) : action(id));
    } catch (err) {
      setError(errorText(err, failure));
    } finally {
      setPendingId(null);
    }
  }

  /** Arm `id`, or run the action if it is already armed. */
  function click(id: string) {
    if (pendingId() !== null) return;
    const current = armed();
    if (current?.id === id) {
      void run(id, current.held);
      return;
    }
    clear();
    setArmed(hold ? { id, held: hold(id) } : { id });
    timer = setTimeout(() => setArmed(null), ARMED_TIMEOUT_MS);
  }

  /**
   * Stand down without running: Escape, or the pointer or focus moving away.
   * Only `id` is disarmed, so leaving one button never disarms another.
   */
  function disarm(id: string) {
    if (armedId() !== id) return;
    clear();
    setArmed(null);
  }

  return { armedId, pendingId, error, held: () => armed()?.held, click, disarm };
}
