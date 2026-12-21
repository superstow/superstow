/**
 * The tab's session: the bearer and the account it is for. Sign-in goes
 * through `beginSession` and sign-out through `endSession` in `../session`.
 *
 * Kept in memory only: neither the bearer nor the account is written to
 * storage, so a reload starts signed out. A page that resumes a kept key (see
 * `resumeSession`) has no bearer of its own: its requests carry the session
 * cookie alone, which the server reads the same way.
 */

import { createSignal } from "solid-js";

export type SessionStatus = "anonymous" | "authenticated";

const [bearer, setBearer] = createSignal<string | null>(null);
const [account, setAccount] = createSignal<string | null>(null);

/** The signed-in account, or null. Reactive. */
export const accountId = account;

/** The bearer to send with each request, or null. */
export function getBearer(): string | null {
  return bearer();
}

export function getStatus(): SessionStatus {
  return account() ? "authenticated" : "anonymous";
}

/** A session is for an account. The bearer is null where the session cookie
 *  carries it instead. */
export function signIn(nextBearer: string | null, nextAccountId: string): void {
  setBearer(nextBearer);
  setAccount(nextAccountId);
}

export function signOut(): void {
  setBearer(null);
  setAccount(null);
}
