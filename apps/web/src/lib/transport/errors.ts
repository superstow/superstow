/**
 * Transport-layer errors the read surfaces classify by `instanceof`.
 *
 * A gateway read can fail three distinguishable ways, and a surface renders a
 * different state for each:
 *   - the vault is locked → `TransportLockedError` (this file),
 *   - the command failed → `ApiErrorResponse` (`@/lib/api/errors`),
 *   - a body would not decrypt → `EnvelopeError` (this file).
 * Keeping "locked" as its own type lets a caller map it to an "unlock your
 * vault" prompt without mistaking it for a not-found or a decrypt failure.
 */
export class TransportLockedError extends Error {
  constructor(message = "vault is locked") {
    super(message);
    this.name = "TransportLockedError";
  }
}

/**
 * The envelope failure codes, elected from the retired browser crypto module.
 * Sealing moved into the engine with files-first, so the class itself is only
 * kept for the decrypt-failure classification the review/read surfaces render
 * (`ProposalBodyResult.decryptError`, the unreadable-note state) — nothing on
 * this side of the boundary seals or unseals any more.
 */
export type EnvelopeErrorCode = "version_mismatch" | "ad_mismatch" | "decrypt_failed" | "malformed";

export class EnvelopeError extends Error {
  readonly code: EnvelopeErrorCode;
  constructor(code: EnvelopeErrorCode, message: string) {
    super(message);
    this.name = "EnvelopeError";
    this.code = code;
  }
}
