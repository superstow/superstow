import { withoutApprovalSecret } from "@/lib/bridge-approval";
import { noteHref, WORKSPACE_HOME } from "@/lib/routes";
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
 * Where a sign-in or an unlock lands. A safe `?return=` wins. Without one, a
 * returning person goes back to a note they opened on this device: `opened`,
 * the note last open here and then the open tabs, the first still there. Only
 * a device with none of them goes to the note changed last, which may be one
 * an agent made and the person never opened; only a vault with no notes yet
 * lands on the welcome page, which is for a new vault. `liveNotes` is asked
 * only when there is no return, and a failure counts as none.
 */
export async function landingAfterSignIn(
  raw: unknown,
  opened: ReadonlyArray<string>,
  liveNotes: () => Promise<
    ReadonlyArray<{ readonly note_id: string; readonly updated_at: string }>
  >,
): Promise<string> {
  if (typeof raw === "string" && safeReturnTo(raw) === raw) return raw;
  const notes = await liveNotes().catch(() => []);
  const live = new Set(notes.map((n) => n.note_id));
  const back = opened.find((id) => live.has(id));
  if (back) return noteHref(back);
  let latest: (typeof notes)[number] | undefined;
  for (const n of notes) if (!latest || n.updated_at > latest.updated_at) latest = n;
  return latest ? noteHref(latest.note_id) : DEFAULT_RETURN_TO;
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
 * raw, so an unsafe one never appears in a URL the app builds itself. `ended`:
 * the session ended while the vault was open, which the screen then says.
 */
export function signinUrlReturningTo(
  raw: unknown,
  opts: { readonly ended?: boolean } = {},
): string {
  const target = safeReturnTo(raw);
  const params = [
    ...(target === DEFAULT_RETURN_TO ? [] : [`return=${encodeURIComponent(target)}`]),
    ...(opts.ended ? ["reason=ended"] : []),
  ];
  return params.length === 0 ? "/signin" : `/signin?${params.join("&")}`;
}
