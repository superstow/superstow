/**
 * Holds the page while a move or rename is saved. It shows as done at once, so with
 * nothing said a tab closed before the write went out would lose it unseen.
 */

import { type Accessor, createSignal } from "solid-js";
import { holdLeaveWarning } from "@/lib/leave-warning";
import { registerEditorFlush } from "./unsaved-edits";

/** A write that ends sooner is not worth a sign. */
export const SAVING_SHOWN_AFTER_MS = 500;

export type MoveSaving = {
  /** Whether a held write has gone on long enough to say so. */
  readonly saving: Accessor<boolean>;
  /** Run `write`. Until it settles the browser asks before the page is left, and a
   *  lock waits for it as it does for typing. */
  readonly hold: <T>(write: () => Promise<T>) => Promise<T>;
};

export function createMoveSaving(): MoveSaving {
  const [shown, setShown] = createSignal(0);
  return {
    saving: () => shown() > 0,
    async hold(write) {
      const stopWarning = holdLeaveWarning();
      let said = false;
      const timer = setTimeout(() => {
        said = true;
        setShown((n) => n + 1);
      }, SAVING_SHOWN_AFTER_MS);
      const writing = write();
      const settled = writing.then(
        () => {},
        () => {},
      );
      const stopFlush = registerEditorFlush(() => settled);
      try {
        return await writing;
      } finally {
        clearTimeout(timer);
        if (said) setShown((n) => n - 1);
        stopFlush();
        stopWarning();
      }
    },
  };
}
