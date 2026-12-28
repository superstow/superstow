/**
 * Session module entry point. The session's state lives in ./session/store,
 * re-exported here as `sessionStore`; this file adds the cross-cutting
 * sign-in (`beginSession`) and teardown (`endSession`), which also reset the
 * content key, notes store, and client id.
 *
 * Sign-in goes through `beginSession` and sign-out through `endSession`
 * (or `signOutOfServer` on the web). The bearer is never persisted: a reload
 * loses it. The server's HttpOnly session cookie survives a reload, which is
 * what lets the unlock screen ask for the passphrase alone, and lets
 * `resumeSession` open the key kept on this device without it;
 * `signOutOfServer` is how that cookie stops working.
 */

import { dropSessionToasts } from "@/components/primitives/toast-store";
import { forgetCarried } from "@/components/reviewing/left-note";
import { resetReviewFilter } from "@/components/reviewing/review-filter";
import { ApiErrorResponse, isApiStatus } from "./api/errors";
import type { LockReason } from "./auth/lock-reason";
import { resetBillingSummary } from "./billing/use-billing-summary";
import { resetBridgeDirectory } from "./bridges/directory";
import { clientIdStore } from "./client-id";
import { resetFolderSettingsStore } from "./folders/settings-store";
import type { ResumeDecision } from "./idle-lock";
import { discardImport, stopImportForLock } from "./notes/import-run";
import { resetNotesStore } from "./notes/store";
import { claimUnsavedEdits, forgetUnsavedEdits } from "./notes/unsaved-edits";
import { dropNotices, dropNoticesHere } from "./notices/store";
import { forgetDeclined } from "./proposals/declined";
import { pendingProposals } from "./proposals/store";
import { turnOffPush } from "./push/push";
import { holdSignedIn, releaseSignedIn } from "./session/signed-in-tabs";
import * as sessionStore from "./session/store";
import { forgetSignedInPrefs, getIdleLockMs } from "./theme";
import { transport } from "./transport";

export { sessionStore };

/**
 * Drop all session-scoped state. Used by the explicit lock, sign-out and any
 * other path that returns the app to a closed vault (e.g. a rejected request).
 * Unsaved edits kept from closed editors go too: they are plaintext, and the
 * key that could seal them is going. A running import stops. The route is
 * responsible for navigation; this function only touches memory.
 *
 * `keepImport` is for a lock, which the same account can undo: the import's
 * result is kept to show after unlocking. Anything else (sign-out, a deleted
 * account) keeps none of it. `idle` is for the idle lock, which leaves the key
 * kept for a reload while another tab is still in use. `reason` is why, for
 * the lock screen if this page is opened again while locked.
 */
export function endSession(
  opts: {
    readonly keepImport?: boolean;
    readonly idle?: boolean;
    readonly reason?: LockReason | null;
    /** The app page it locked on, for the unlock to go back to. */
    readonly page?: string | null;
  } = {},
): void {
  // Before the key goes: a running import aborts its request rather than
  // carrying on behind the lock screen.
  if (opts.keepImport) stopImportForLock();
  else discardImport();
  sessionStore.signOut();
  void releaseSignedIn();
  transport.lock({
    ...(opts.idle ? { ifIdleFor: getIdleLockMs() } : {}),
    reason: opts.reason ?? null,
    page: opts.page ?? null,
  });
  resetNotesStore();
  resetFolderSettingsStore();
  resetBillingSummary();
  // Proposals carry paths, frontmatter and summaries; neither they nor the
  // bridges' names outlive the session, even before the workspace unmounts.
  pendingProposals.reset();
  resetBridgeDirectory();
  // The queue's kept filter names bridges, and what waits to be shown on it
  // names notes by path.
  resetReviewFilter();
  forgetCarried();
  // Toasts name notes, and an Undo cannot run on a locked vault.
  dropSessionToasts();
  forgetDeclined();
  // An idle lock ends this tab only: another may still be in use.
  if (opts.idle) dropNoticesHere();
  else dropNotices();
  forgetUnsavedEdits();
  clientIdStore.reset();
}

/**
 * Sign `accountId` in. Every sign-in goes through here rather than
 * `sessionStore.signIn`, so edits kept for a different account are dropped
 * before this one can see them. A sign-in with a bearer names its server
 * session, `sessionId`, which this tab then marks as in use (see
 * `signed-in-tabs`); a page that opened the kept key has neither, and follows
 * the session cookie.
 */
export function beginSession(bearer: string | null, accountId: string, sessionId?: string): void {
  claimUnsavedEdits(accountId);
  sessionStore.signIn(bearer, accountId);
  if (bearer && sessionId) holdSignedIn(sessionId);
  else void releaseSignedIn();
}

/**
 * A page that has just loaded with no key: open the one this device kept, if
 * the server session is still there, it is for the same account, and the lock
 * time has not passed since the last activity. The session then runs on the
 * cookie alone. Anything else leaves the vault locked, for the unlock screen.
 */
export async function resumeSession(
  opts: { readonly unlockedElsewhere?: boolean } = {},
): Promise<ResumeDecision> {
  let accountId: string;
  try {
    accountId = (await transport.account.get()).account_id;
  } catch (err) {
    // The server refused: no session for this browser, so what was kept is of
    // no use and goes now. No answer, or a failing server, leaves it. The unlock screen sorts out
    // which it was.
    if (err instanceof ApiErrorResponse && err.status < 500) transport.lock();
    return "none";
  }
  const decision = await transport
    .resume({ accountId, timeoutMs: getIdleLockMs(), ...opts })
    .catch((): ResumeDecision => "none");
  if (decision === "resume") beginSession(null, accountId);
  return decision;
}

/** What the server says of a session. Its own answer only: no answer, a
 *  failing server or a proxy's 401 is `"unclear"`. */
async function askAbout(bearer: string | null): Promise<"live" | "gone" | "unclear"> {
  try {
    await transport.account.get({ bearer });
    return "live";
  } catch (err) {
    return isApiStatus(err, 401) && err.code === "not_authenticated" ? "gone" : "unclear";
  }
}

/**
 * Ask the server whether this tab's session has ended. `"tab"`: the one its
 * own bearer names has, and the browser's cookie still carries another that is
 * live. `"browser"`: it has, and the cookie's is not known to be live. Null: it
 * has not, or there was no clear answer, or the tab has signed in or out
 * meanwhile.
 */
export async function checkSession(): Promise<"browser" | "tab" | null> {
  const accountId = sessionStore.accountId();
  const bearer = sessionStore.getBearer();
  if (!accountId || (await askAbout(bearer)) !== "gone") return null;
  const ended = bearer !== null && (await askAbout(null)) === "live" ? "tab" : "browser";
  const same = sessionStore.accountId() === accountId && sessionStore.getBearer() === bearer;
  return same ? ended : null;
}

/**
 * The server says this tab's session has ended: drop what a sign-out drops.
 * Nothing is sent, since there is no session left to end, and notifications
 * stay chosen for this account's next sign-in here. Where only this tab's
 * session ended, what the browser's other tabs share is left to them, as an
 * idle lock leaves it.
 */
export function dropEndedSession(ended: "browser" | "tab"): void {
  endSession({ idle: ended === "tab" });
  if (ended === "browser") forgetSignedInPrefs();
}

/**
 * End the server sessions behind this tab, after dropping local state.
 *
 * Web only. The session cookie is HttpOnly, so JavaScript cannot clear it, and
 * `endSession` alone would leave it authorising requests: anyone opening the
 * app on the same browser afterwards would get past the session probe and
 * could list note paths and frontmatter. The server's sign-out ends the
 * session this tab's bearer names and the one the cookie carries, which can
 * be another tab's, and clears the cookie. Best-effort by design: if the
 * server cannot be reached the local state is still dropped, and the session
 * expires on its own schedule.
 *
 * The key and everything read with it go before this first waits, so a
 * server that is slow or never answers cannot leave the tab readable: a
 * caller can move on as soon as it has called this. The requests that follow
 * name the session by the bearer taken first.
 */
export async function signOutOfServer(): Promise<void> {
  const bearer = sessionStore.getBearer();
  transport.forgetKept();
  endSession();
  forgetSignedInPrefs();
  // Both at once, and sent to outlive the page: the tab may close as soon as
  // it has gone home, and a sign-out queued behind the push removal would
  // then never leave, keeping the cookie live. The server drops the session's
  // subscription with the session anyway; this is so the next person to sign
  // in on this browser starts with notifications off.
  const ending = (async () => {
    try {
      await transport.auth.signOut(bearer);
    } catch {
      // Unreachable server, or no answer in time: nothing more this tab can do.
    }
  })();
  await Promise.all([turnOffPush({ bearer }), ending]);
}
