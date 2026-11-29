/**
 * The room toasts take at the bottom of the screen, published as the
 * `--toast-room` custom property on the root element so the page can leave it
 * free instead of putting a button under a toast.
 *
 * Several toast stacks can show at once (each surface owns one), and they all
 * sit in the same corner, so the room is the largest any of them claims. The
 * property is removed, not zeroed, when none does: every reader falls back to
 * `0px`, and an unset property leaves the root's inline style as it was.
 */

const PROPERTY = "--toast-room";

const claims = new Map<symbol, number>();

function publish(): void {
  if (typeof document === "undefined") return;
  const style = document.documentElement.style;
  const room = Math.max(0, ...claims.values());
  if (room > 0) style.setProperty(PROPERTY, `${Math.ceil(room)}px`);
  else style.removeProperty(PROPERTY);
}

export type ToastRoomClaim = {
  /** The room this claimant needs now, in CSS pixels from the screen's bottom. */
  set: (px: number) => void;
  /** Give the room back. */
  release: () => void;
};

export function claimToastRoom(): ToastRoomClaim {
  const key = Symbol("toast-room");
  return {
    set(px) {
      claims.set(key, px);
      publish();
    },
    release() {
      if (claims.delete(key)) publish();
    },
  };
}
