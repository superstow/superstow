/**
 * A key change left owed, finished with nobody asking.
 *
 * Disconnecting a bridge moves the shared key, which only an unlocked browser can
 * do. Where that part did not finish (the tab closed, the network went, the bridge
 * was disconnected elsewhere), the server refuses what agents write to shared notes
 * until it does. So while the app is open it asks whether one is owed, soon after
 * unlock and when a bridge is disconnected elsewhere, and finishes it. The transport
 * decides whether it may (`finishKeyChange`); what it leaves for the person is held
 * here, for the bell to say.
 *
 * A try that failed is not repeated on a timer: the next one waits for the person
 * to come back to the page or the network to return, and for a gap that doubles.
 */

import { type Accessor, createSignal } from "solid-js";
import { apiDetail, errorText } from "@/lib/api/errors";
import { realtime } from "@/lib/realtime";
import { transport } from "@/lib/transport";
import type { KeyChangeCheck } from "@/lib/transport/types";
import { createHold } from "@/lib/ui/shared-query";

/** After an unlock: once the page has made its own first reads. */
const UNLOCKED_MS = 3000;
/** After a bridge is disconnected elsewhere, at least: that browser moves the key
 *  itself, and two at once would only refuse each other. */
const HEARD_MS = 20_000;
/** From one try to the next, doubled each time up to the most. */
const GAP_MS = 60_000;
const MAX_GAP_MS = 60 * 60_000;

/** Why it did not finish, with the check the person can accept, if it was one; null
 *  while nothing is known to be wrong. */
const [stuck, setStuck] = createSignal<{
  readonly why: string;
  readonly check?: KeyChangeCheck;
} | null>(null);
const [dismissed, setDismissed] = createSignal(false);
const [finishing, setFinishing] = createSignal(false);

export const KEY_CHANGE_TITLE = "Disconnecting a bridge is not finished";
/** What the notice says, before why. */
export const KEY_CHANGE_TEXT =
  "Your shared notes still have to move to a new key. Until they do, what your agents write to them may be refused.";

/** The app is open: something holds this. */
let open = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
/** The last look or try failed, so coming back to the page looks again. */
let unsettled = false;
let tries = 0;
/** No try of this page's own before this. */
let notBefore = 0;
/** Moved on as the app closes, so what is still out says nothing to the next. */
let session = 0;

const forget = () => {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  running = false;
  unsettled = false;
  tries = 0;
  notBefore = 0;
  session++;
  setStuck(null);
  setDismissed(false);
  setFinishing(false);
};

/** Nothing is owed: what goes wrong later is news, and is tried as soon. Not before
 *  the gap since the last try (`notBefore`), so a server that keeps saying a change is
 *  owed gets one try a minute at most. */
function settled(): void {
  unsettled = false;
  tries = 0;
  setStuck(null);
  setDismissed(false);
}

/** Look after `ms`, or once the gap since the last try is over. One at a time: a
 *  look already waiting is soon enough. */
function lookIn(ms: number): void {
  if (!open || timer !== null) return;
  timer = setTimeout(
    () => {
      timer = null;
      if (running) lookIn(HEARD_MS);
      else void look();
    },
    Math.max(ms, notBefore - Date.now()),
  );
}

async function look(asked = false): Promise<void> {
  if (running || !transport.isUnlocked()) return;
  const mine = session;
  running = true;
  let trying = asked;
  try {
    if (!asked && (await transport.bridges.keyChangeOwed())) {
      if (session !== mine) return;
      trying = true;
      notBefore = Date.now() + Math.min(GAP_MS * 2 ** tries++, MAX_GAP_MS);
    }
    if (trying) {
      setFinishing(true);
      // Only what the notice shows: anything else it would pass over is shown next.
      const shown = asked ? stuck()?.check : undefined;
      await transport.bridges.finishKeyChange({ accepts: shown ? [shown] : [] });
    }
    if (session === mine) settled();
  } catch (err) {
    if (session !== mine) return;
    unsettled = true;
    // A look that failed knows of nothing owed.
    if (trying) {
      setStuck({
        why: errorText(err, "The server did not take the change."),
        check: apiDetail(err, "check") as KeyChangeCheck | undefined,
      });
    }
  } finally {
    if (session === mine) {
      running = false;
      setFinishing(false);
    }
  }
}

const hold = createHold(() => {
  forget();
  open = true;
  const back = () => {
    if (unsettled && document.visibilityState === "visible") lookIn(1000);
  };
  const stopEvents = realtime.subscribeToEvents((event, { history }) => {
    if (event.type === "resync" || (event.type === "bridge.disconnected" && !history)) {
      lookIn(HEARD_MS * (1 + Math.random() / 2));
    }
  });
  // A save of a shared note pays it too.
  const stopMoves = transport.onSharedKeyMoved(settled);
  document.addEventListener("visibilitychange", back);
  window.addEventListener("pageshow", back);
  window.addEventListener("online", back);
  lookIn(UNLOCKED_MS);
  return () => {
    open = false;
    stopEvents();
    stopMoves();
    document.removeEventListener("visibilitychange", back);
    window.removeEventListener("pageshow", back);
    window.removeEventListener("online", back);
    forget();
  };
});

export interface KeyChange {
  /** Why the key change is not finished, while it is owed and a try failed. Null
   *  once dismissed, until it is finished or the next unlock. */
  readonly stuck: Accessor<string | null>;
  readonly finishing: Accessor<boolean>;
  /** The person asks for it. */
  readonly finish: () => void;
  readonly dismiss: () => void;
}

/** Finish what is owed for as long as the calling component is mounted. */
export function useKeyChange(): KeyChange {
  hold();
  return {
    stuck: () => (dismissed() ? null : (stuck()?.why ?? null)),
    finishing,
    finish: () => void look(true),
    dismiss: () => setDismissed(true),
  };
}

/** A disconnect here did not finish: look again soon, if the app is open. */
export function keyChangeUnfinished(): void {
  unsettled = true;
  lookIn(HEARD_MS);
}
