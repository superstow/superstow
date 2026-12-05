/**
 * The tab's session: the bearer and the account it is for. Sign-in goes
 * through `beginSession` and sign-out through `endSession` in `../session`.
 *
 * Kept in memory only, like the content key: neither the bearer nor the
 * account is written to storage, so a reload starts signed out and the reload
 * re-lock flow finds no session state lingering.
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
  return bearer() && account() ? "authenticated" : "anonymous";
}

/** A session is the bearer and the account together, never one of them. */
export function signIn(nextBearer: string, nextAccountId: string): void {
  setBearer(nextBearer);
  setAccount(nextAccountId);
}

export function signOut(): void {
  setBearer(null);
  setAccount(null);
}
