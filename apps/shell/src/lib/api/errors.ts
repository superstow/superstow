/**
 * The error envelope every endpoint returns on failure. Discriminated union
 * keyed by `code`; surfaces match on the code rather than parsing strings.
 *
 * The shape is the contract — the Rust backend in the consolidated backend
 * pass returns the same envelope. Adding a code here means the server gets
 * an enum variant.
 */
export type ApiErrorCode =
  | "not_authenticated"
  | "not_authorized"
  | "not_found"
  | "rate_limited"
  | "invalid_input"
  | "conflict"
  | "passphrase_too_weak"
  | "account_lapsed"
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
