/**
 * Transport-layer errors the read surfaces classify by `instanceof`.
 *
 * A gateway read can fail three distinguishable ways, and a surface renders a
 * different state for each:
 *   - the vault is locked (no content key) → `TransportLockedError` (this file),
 *   - the server/HTTP call failed → `ApiErrorResponse` (`@/lib/api/errors`),
 *   - the ciphertext won't decrypt → `EnvelopeError` (`@/lib/crypto`).
 * Keeping "locked" as its own type lets a caller map it to an "unlock your
 * vault" prompt without mistaking it for a not-found or a decrypt failure.
 */
export class TransportLockedError extends Error {
  constructor(message = "vault is locked: no content key") {
    super(message);
    this.name = "TransportLockedError";
  }
}
