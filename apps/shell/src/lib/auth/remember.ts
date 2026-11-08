/**
 * The "stay signed in" choice, remembered for the unlock screen.
 *
 * Unlocking re-runs the login call, which mints a fresh server session, and
 * the server defaults an absent `remember` to a long session. Without this the
 * first reload would silently turn a short session into a long one. It is a
 * preference, not a secret, so it lives in localStorage; when storage is
 * unavailable the safer short session is assumed.
 */

const KEY = "superstow_remember";

export function saveRememberChoice(remember: boolean): void {
  try {
    localStorage.setItem(KEY, remember ? "1" : "0");
  } catch {
    // Storage disabled: the unlock falls back to a short session.
  }
}

export function loadRememberChoice(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}
