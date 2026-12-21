import { withoutApprovalSecret } from "@/lib/bridge-approval";
import { WORKSPACE_HOME } from "@/lib/routes";
import type { LockReason } from "./lock-reason";

/**
 * Where to land after unlocking.
 *
 * Extracted from the unlock route so the rules are testable, which they were
 * not while inlined in a component.
 */

/** Auth surfaces are never a valid destination: returning to one loops. */
const AUTH_PREFIXES = ["/unlock", "/signin", "/signup"] as const;

/** Where an unlock with no usable `?return=` should land. */
export const DEFAULT_RETURN_TO = WORKSPACE_HOME;

/**
 * Validate a `?return=` value.
 *
 * Rejects anything that is not a same-origin app path — a protocol-relative
 * `//evil.example` (or a disguised one) would otherwise be an open redirect —
 * and anything that would send the user straight back to an auth screen.
 */
export function safeReturnTo(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_RETURN_TO;
  if (!raw.startsWith("/") || raw.startsWith("//")) return DEFAULT_RETURN_TO;
  // The URL parser treats a backslash as a slash and strips tabs and newlines,
  // so `/\evil.example` or `/<tab>/evil.example` would become `//evil.example`
  // after this check had passed it. Neither belongs in an app path.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point
  if (/[\\\u0000-\u001f\u007f]/.test(raw)) return DEFAULT_RETURN_TO;
  if (AUTH_PREFIXES.some((prefix) => raw.startsWith(prefix))) return DEFAULT_RETURN_TO;
  return raw;
}

/**
 * The unlock URL that brings the user back to where they were.
 *
 * Every path into the lock screen wants this — the explicit "Lock vault"
 * control, the idle lock, the shell's locked-route guard, and a surface that
 * discovers mid-read that the key has gone. They all used to build the query
 * string by hand; one helper keeps the parameter name in step with
 * {@link safeReturnTo}, which reads it back. `reason` says why, for the lock
 * screen's sentence; none for a surface that found the key already gone. A `?return=` is sent with the unlock
 * page's requests, so a bridge's approval secret never goes in it.
 */
export function unlockUrlReturningTo(here: string, reason?: LockReason): string {
  const back = `/unlock?return=${encodeURIComponent(withoutApprovalSecret(here))}`;
  return reason ? `${back}&reason=${reason}` : back;
}

/**
 * The sign-in URL that carries a `?return=` on, for an unlock that found no
 * server session. Without it a deep link survived the lock screen and was
 * dropped at sign-in. The value is re-validated here rather than forwarded
 * raw, so an unsafe one never appears in a URL the app builds itself.
 */
export function signinUrlReturningTo(raw: unknown): string {
  const target = safeReturnTo(raw);
  return target === DEFAULT_RETURN_TO ? "/signin" : `/signin?return=${encodeURIComponent(target)}`;
}
