/**
 * The error envelope every endpoint returns on failure. Discriminated union
 * keyed by `code`; surfaces match on the code rather than parsing strings.
 *
 * The shape is the contract — the Rust backend in the consolidated backend
 * pass returns the same envelope. Adding a code here means the server gets
 * an enum variant.
 */

import { onceTimeOnSale } from "@/lib/billing/plans";

export type ApiErrorCode =
  | "not_authenticated"
  | "not_found"
  | "rate_limited"
  | "invalid_input"
  | "conflict"
  | "passphrase_too_weak"
  | "account_closed"
  | "decryption_failed"
  | "no_key_wrap"
  | "quota_exceeded"
  | "invite_required"
  | "server_error";

export type ApiError = {
  readonly code: ApiErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown>;
};

/** Thrown by the typed client when a response is non-2xx. */
export class ApiErrorResponse extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  /** `forPerson`: this app wrote the message for the person to read. A server's
   *  never is, whatever it says, so nothing shows it as the app's own words. */
  constructor(
    status: number,
    error: ApiError,
    readonly forPerson = false,
  ) {
    super(error.message);
    this.name = "ApiErrorResponse";
    this.code = error.code;
    this.status = status;
    this.details = error.details;
  }
}

/** Whether `err` is an answer with this HTTP status, from the server or shaped
 *  as one here. */
export function isApiStatus(err: unknown, status: number): err is ApiErrorResponse {
  return err instanceof ApiErrorResponse && err.status === status;
}

/** Whether `err` says the thing changed since it was read. By code, not status:
 *  a 409 refusal written with code invalid_input (`personRefusal`) is not one. */
export function isConflict(err: unknown): err is ApiErrorResponse {
  return err instanceof ApiErrorResponse && err.code === "conflict";
}

/** One field of an answer's details, or undefined for anything else. */
export function apiDetail(err: unknown, key: string): unknown {
  return err instanceof ApiErrorResponse ? err.details?.[key] : undefined;
}

/** Whether a 409 names `doc` among the documents that changed since they were
 *  read (details `docs`, a list of names). */
export function isStaleDoc(err: unknown, doc: string): boolean {
  if (!isApiStatus(err, 409)) return false;
  const docs = err.details?.docs;
  return Array.isArray(docs) && docs.includes(doc);
}

/** A refusal this app wrote for the person to read. Not code "conflict":
 *  surfaces answer that with a changed-text dialog of their own. */
export function personRefusal(
  message: string,
  details?: Record<string, unknown>,
): ApiErrorResponse {
  return new ApiErrorResponse(
    409,
    { code: "invalid_input", message, ...(details ? { details } : {}) },
    true,
  );
}

/** A conflict this app wrote for the person: read again, then try again. Code
 *  "conflict", so surfaces that offer a changed-text dialog still offer it. */
export function personConflict(message: string): ApiErrorResponse {
  return new ApiErrorResponse(409, { code: "conflict", message }, true);
}

/** What a person reads when a write would pass the account's storage limit.
 *  Every plan has one; only the free plan gets more room by adding time. */
export const STORAGE_FULL_MESSAGE = `Your storage is full. Delete notes and empty the trash to make room.${onceTimeOnSale(
  " On the free plan, adding time also gives more room.",
)}`;

/** What a person reads when approving a bridge past the plan's bridge limit. */
export const BRIDGE_LIMIT_MESSAGE = `The free plan connects one bridge, which every app on one computer shares. ${onceTimeOnSale(
  "Disconnect it, or add time for more.",
  "Disconnect it to connect another.",
)}`;

/** What a person reads when a request could not reach the server at all. */
export const NETWORK_MESSAGE = "Couldn't reach the server. Check your connection.";

/** Who reached a daily limit on saving, by the name the server gives the limit:
 *  the account its own, or free accounts together the part they share. */
const DAILY_LIMITS: ReadonlyMap<unknown, string> = new Map([
  ["daily_writes", "Your account has reached its limit for saving in one day."],
  [
    "shared_daily_writes",
    "Free accounts together have reached the limit for saving in one day, and yours has used the part that is its own.",
  ],
]);

/** What a person reads when the server takes no more from the account today,
 *  with when it does again. Null for any other error. */
export function dailyLimitMessage(err: unknown): string | null {
  const reached = DAILY_LIMITS.get(apiDetail(err, "limit"));
  if (reached === undefined) return null;
  const secs = apiDetail(err, "retry_after_secs");
  const minutes = typeof secs === "number" && secs > 0 ? Math.ceil(secs / 60) : null;
  const wait =
    minutes === null
      ? "later"
      : minutes > 60
        ? `in about ${Math.ceil(minutes / 60)} hours`
        : `in about ${minutes === 1 ? "a minute" : `${minutes} minutes`}`;
  return `${reached} Try again ${wait}.`;
}

/** What a person reads for `err`: `quota` for a plan limit (code
 *  quota_exceeded; the storage limit unless the caller says otherwise), the
 *  daily limit on saving in words of this app's own, an
 *  answer's message only when this app wrote it for them (a server's own words
 *  never show), an error's message, or `fallback` when neither says anything. */
export function errorText(
  err: unknown,
  fallback: string,
  quota: string = STORAGE_FULL_MESSAGE,
): string {
  if (err instanceof ApiErrorResponse) {
    if (err.code === "quota_exceeded") return quota;
    return dailyLimitMessage(err) ?? ((err.forPerson && err.message) || fallback);
  }
  // A request that never reached the server rejects with a TypeError carrying
  // the browser's own words ("Failed to fetch", "Load failed"), wrapped or not
  // by the client's NetworkError. Those words are not written for the person.
  if (err instanceof TypeError) return NETWORK_MESSAGE;
  if (err instanceof Error) return err.message || fallback;
  return fallback;
}
