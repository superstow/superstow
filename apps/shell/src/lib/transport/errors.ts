/**
 * Transport-layer errors the read surfaces classify by `instanceof`.
 *
 * A gateway read can fail three distinguishable ways, and a surface renders a
 * different state for each:
 *   - the vault is locked → `TransportLockedError` (this file),
 *   - the command failed → `ApiErrorResponse` (`@/lib/api/errors`),
 *   - a body would not decrypt → `EnvelopeError` (`@/lib/crypto/envelope`,
 *     re-exported here so there is one class for `instanceof` to match).
 * Keeping "locked" as its own type lets a caller map it to an "unlock your
 * vault" prompt without mistaking it for a not-found or a decrypt failure.
 */

import { ApiErrorResponse } from "@/lib/api/errors";
import type { PlanError } from "@/lib/folders/plan";

export class TransportLockedError extends Error {
  constructor(message = "vault is locked") {
    super(message);
    this.name = "TransportLockedError";
  }
}

/** An accept of a proposal another try or device has settled already. */
export const ALREADY_SETTLED =
  "This proposal was already settled, so any changes made here were not applied. Open the note to make them.";

/** Why an accept or discard of a proposal sealed under an older shared key
 *  cannot be undone. */
export const UNDO_OLDER_KEY =
  "It can't be undone: the shared key changed after it was proposed, when a bridge was disconnected or re-secured.";

/** The same, said before the person accepts or discards one. */
export const NO_UNDO_AHEAD =
  "Accepting or discarding this can't be undone: the shared key changed after it was proposed, when a bridge was disconnected or re-secured.";

/** Why the server refused any other undo. */
export const UNDO_REFUSED =
  "It can't be undone any more: the note changed since, or the time to undo has passed. Edit the note instead.";

/** Why a proposal the server no longer has cannot be accepted or discarded.
 *  Only a settled one is deleted in time; one waiting goes with its note. */
export const PROPOSAL_GONE =
  "This proposal is no longer there: it was accepted or discarded a while ago, or its note was erased. Nothing was changed.";

/** Why a proposal the server no longer has cannot be undone. */
export const UNDO_GONE =
  "It can't be undone any more: this proposal is no longer kept. One goes when its note is erased, and about 30 days after it is accepted or discarded.";

/** A bridge's name in a sentence: `opening` where it starts one, `inline`
 *  anywhere else. They differ only for a bridge whose name is not known. */
export type BridgeNaming = { readonly inline: string; readonly opening: string };

/** What a person is told about a bridge kept on an old key. */
export const keptBehindMessage = (
  bridge: string | BridgeNaming,
  what: "proposal" | "note" = "proposal",
) => {
  const { inline, opening } =
    typeof bridge === "string" ? { inline: bridge, opening: bridge } : bridge;
  return `${opening} is behind: this ${what} is sealed under an older shared key than the one this device knows is current, so a bridge you disconnected could read it. The server may be hiding a key change from ${inline}. ${
    what === "note"
      ? "Disconnect that bridge, and connect it again only if you still use it."
      : "Disconnect it, then approve it again."
  }`;
};

/**
 * Why an envelope would not open. The review and read surfaces render these
 * (`ProposalBodyResult.decryptError`, the unreadable-note state).
 */
export { EnvelopeError, type EnvelopeErrorCode } from "@/lib/crypto/envelope";

/** A planner's refusal as the error envelope the interface already shows, so a
 *  "folder already exists" reads the same as it did when the server decided it.
 *  Its words are for the person. */
export function planErrorResponse(err: PlanError): ApiErrorResponse {
  const status = err.code === "conflict" ? 409 : err.code === "not_found" ? 404 : 400;
  const code = err.code === "invalid" ? "invalid_input" : err.code;
  const { message, details } = err;
  return new ApiErrorResponse(status, { code, message, ...(details ? { details } : {}) }, true);
}
