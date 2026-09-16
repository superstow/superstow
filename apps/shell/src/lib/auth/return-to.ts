/**
 * Where to land after unlocking.
 *
 * Extracted from the unlock route so both the web and desktop entry screens
 * share one guard rather than each carrying a copy — and so the rules are
 * testable, which they were not while inlined in a component.
 */

/** Auth surfaces are never a valid destination: returning to one loops.
 *
 * One entry, since the sign-in and sign-up routes went with the web client. */
const AUTH_PREFIXES = ["/unlock"] as const;

/** Where an unlock with no usable `?return=` should land. */
export const DEFAULT_RETURN_TO = "/welcome";

/**
 * Validate a `?return=` value.
 *
 * Rejects anything that is not a same-origin app path — a protocol-relative
 * `//evil.example` would otherwise be an open redirect — and anything that would
 * send the user straight back to an auth screen.
 */
export function safeReturnTo(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_RETURN_TO;
  if (!raw.startsWith("/") || raw.startsWith("//")) return DEFAULT_RETURN_TO;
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
 * {@link safeReturnTo}, which reads it back.
 */
export function unlockUrlReturningTo(here: string): string {
  return `/unlock?return=${encodeURIComponent(here)}`;
}
