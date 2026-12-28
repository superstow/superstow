/**
 * Connects real user interaction to the web idle lock, and locks when it fires.
 * Also closes the vault here when another tab of this browser closes it: a Lock,
 * Sign out or Forget this device there, heard at once, or the key kept on this
 * device found wiped, for a tab that heard nothing. So does the server saying
 * that this tab's session has ended (from Settings on another device, say): then
 * the person signs in again. And tells the other tabs when a page here moves the
 * shared key, so an Undo there that the new key would refuse goes.
 *
 * Mounted in the app layout, so it only exists while the vault is open.
 * Locking goes through the same path
 * as the "Lock vault" control: the key leaves memory and the user lands on the
 * unlock screen with `?return=` pointing back where they were. The server
 * session is left alone, so unlocking asks for the passphrase only.
 */

import { onCleanup, onMount } from "solid-js";
import { startIdleLock } from "@/lib/idle-lock";
import { importHoldsIdleLock } from "@/lib/notes/import-run";
import { flushOpenEditors } from "@/lib/notes/unsaved-edits";
import { relayKeyMoves } from "@/lib/proposals/key-moved";
import { checkSession, sessionStore } from "@/lib/session";
import { doubtSession, onSessionDoubted } from "@/lib/session/doubt";
import { hearOtherTabs } from "@/lib/session/other-tabs";
import { useSessionNav } from "@/lib/session-nav";
import { getIdleLockMs } from "@/lib/theme";
import { transport } from "@/lib/transport";

/** How often an open tab looks at the kept key: as often as the idle lock. */
const LOOK_EVERY_MS = 15_000;

/** A lock named for another account than this tab's: not this tab's to follow.
 *  A tab whose account is not known follows every lock. */
function isOtherAccount(accountId: string | undefined): boolean {
  const mine = sessionStore.accountId();
  return accountId !== undefined && mine !== null && accountId !== mine;
}

export function WebLockWatcher() {
  const { here, leaveEnded, lockVault, signOut } = useSessionNav();

  onMount(() => {
    // One close at a time: a lock heard from another tab and this tab's own
    // idle lock must not both save, lock and navigate. A sign-out still goes
    // ahead of a lock under way, since it ends more. A lock that comes while a
    // sign-out waits on open editors drops the key once they have saved, for
    // at most the same wait as any lock, rather than when the sign-out next
    // moves on; the sign-out carries on to the end.
    let closing: "lock" | "sign-out" | null = null;
    const lockOnce: typeof lockVault = (...args) => {
      if (closing === "sign-out") {
        const saving = flushOpenEditors();
        if (saving) void saving.then(() => transport.lock());
        else transport.lock();
      }
      if (closing) return;
      closing = "lock";
      lockVault(...args);
    };
    const signOutOnce = () => {
      if (closing === "sign-out") return;
      closing = "sign-out";
      void signOut({ othersTold: true });
    };

    // A refused request or connection is only a reason to ask. The answer is
    // acted on even if a page has moved on to the lock screen meanwhile, as an
    // open note does when it is refused: the key is still in memory then. A
    // doubt raised during the check is dropped; the connection keeps retrying,
    // and raises another each time it is refused.
    let checking = false;
    const leaving = () => closing === "sign-out";
    const check = async () => {
      if (checking || leaving()) return;
      checking = true;
      const page = here();
      const ended = await checkSession();
      checking = false;
      if (!ended || leaving()) return;
      closing = "sign-out";
      await leaveEnded(ended, page);
    };
    const stopDoubting = onSessionDoubted(() => void check());
    // Back online, ask at once: the connection may be waiting to try again.
    window.addEventListener("online", doubtSession);

    const lock = startIdleLock({
      timeoutMs: getIdleLockMs,
      // A reload is not activity: the period runs on from the last activity
      // stored with the kept key.
      since: transport.lastActiveAt(),
      // Nor is this tab the only one: the kept key carries the last activity
      // in any tab.
      elsewhere: async () => {
        const kept = await transport.keptActivity();
        return typeof kept === "object" && kept !== null ? kept.lastActive : null;
      },
      onIdle: () => lockOnce("idle"),
      // An import is work the person is waiting on, however long it goes
      // without a click; not while it only waits for the network, though.
      // Lock vault still locks at once. The key kept for a reload counts the
      // import as activity too, or a reload after it would ask for the passphrase.
      held: () => {
        const held = importHoldsIdleLock();
        if (held) transport.markActive();
        return held;
      },
    });

    // The key kept for a reload counts its lock time from the same activity.
    const markActive = () => {
      lock.markActive();
      transport.markActive();
    };
    // Pointer, key and wheel cover every way this app is driven, including
    // reading a long note by scrolling alone. Capture phase, so a component
    // that stops propagation (a listbox, an editor keymap) still counts as
    // activity; otherwise the vault could lock under a busy user.
    const events = ["pointerdown", "keydown", "wheel"] as const;
    for (const type of events) {
      document.addEventListener(type, markActive, { capture: true, passive: true });
    }
    // The kept key wiped since this tab kept or opened it: another tab locked,
    // signed out or forgot this device, or no tab was used for the lock time.
    // A backstop for a tab that heard nothing of it. This tab cannot tell
    // which, so the lock screen names them all.
    // Another account's key in its place: a sign-in to that account in another
    // tab, which moved the session cookie to it. A tab with no session of its
    // own follows the cookie, so its requests would now go as that account,
    // under this one's key: it locks. A tab with its own session goes on.
    const look = () =>
      void transport.keptActivity().then((kept) => {
        if (kept === "gone") lockOnce("elsewhere", { othersTold: true });
        else if (kept === "other-account" && !sessionStore.getBearer()) {
          lockOnce("account", { othersTold: true });
        }
      });
    const looking = setInterval(look, LOOK_EVERY_MS);

    // A hidden tab's timers are throttled, and a frozen one's do not run; look
    // again the moment it returns.
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      lock.check();
      look();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", onVisible);

    // Another tab closed the vault: this one follows, saving what is open
    // first. Its idle lock only asks this one to look: it may be in use here.
    const stopHearing = hearOtherTabs((signal) => {
      if (signal.kind === "signed-out") signOutOnce();
      else if (signal.kind === "locked" && isOtherAccount(signal.accountId)) return;
      else if (signal.kind === "locked" && signal.reason === "idle") lock.check();
      else if (signal.kind === "locked") lockOnce(signal.reason, { othersTold: true });
    });

    // The person forgot this device in another tab, or its record has gone: what is
    // open saves, then locks.
    const stopForgotten = transport.onForgottenElsewhere(() =>
      lockOnce("forgot", { othersTold: true }),
    );

    // A disconnect or Re-secure on this page: an Undo another tab still offers
    // for a proposal sealed under the old key goes there.
    const stopRelaying = relayKeyMoves();

    onCleanup(() => {
      stopDoubting();
      window.removeEventListener("online", doubtSession);
      stopHearing();
      stopForgotten();
      stopRelaying();
      clearInterval(looking);
      for (const type of events) document.removeEventListener(type, markActive, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onVisible);
      lock.stop();
    });
  });

  return null;
}
