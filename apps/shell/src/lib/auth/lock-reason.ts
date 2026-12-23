/**
 * Why the vault locked, carried to the lock screen as `?reason=`, and the
 * sentence it shows for each.
 */

export type LockReason =
  /** The person chose Lock vault. */
  | "locked"
  /** The lock time passed with no activity, in an open page. */
  | "idle"
  /** This device's sharing record was forgotten, here or in another tab. */
  | "forgot"
  /** A page loaded after the lock time had passed, so the kept key was wiped. */
  | "reload"
  /** The passphrase was changed in another tab. */
  | "passphrase"
  /** The key kept on this device went while this page was open, and it was not
   *  told why: a lock, sign-out or Forget in another tab, or the lock time
   *  passing with no tab in use. */
  | "elsewhere"
  /** Another account signed in on this browser, and this page had no session
   *  of its own: its requests would have gone as that account. */
  | "account";

const SENTENCES: Readonly<Record<LockReason, string>> = {
  locked: "You locked your vault. Enter your passphrase to unlock.",
  idle: "Your vault locked after your lock time passed with no activity. Enter your passphrase to unlock.",
  forgot:
    "This device's sharing record was forgotten, so your vault locked. Enter your passphrase to unlock.",
  reload:
    "Your lock time had passed since you last used Superstow here, so the key on this device was wiped. Enter your passphrase to unlock.",
  passphrase:
    "Your passphrase was changed in another tab, so your vault locked. Enter your new passphrase to unlock.",
  elsewhere:
    "Your vault was locked in another tab, or after your lock time passed. Enter your passphrase to unlock.",
  account:
    "Another account signed in on this browser, so your vault locked. Enter your passphrase to unlock.",
};

const UNSAID = "Enter your passphrase to unlock your vault.";

/** A `?reason=` value read back, or null for one this app did not write. */
export function lockReasonOf(raw: unknown): LockReason | null {
  return typeof raw === "string" && Object.hasOwn(SENTENCES, raw) ? (raw as LockReason) : null;
}

/** What the lock screen says; with no reason, only what to do. */
export function lockReasonSentence(reason: LockReason | null): string {
  return reason ? SENTENCES[reason] : UNSAID;
}
