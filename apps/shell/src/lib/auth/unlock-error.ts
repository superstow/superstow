/**
 * Map whatever an unlock threw to the error code the auth forms render.
 *
 * Signing in now has two steps that can fail differently: the server checking
 * the passphrase hash, and the browser opening the account's key wrap. Both
 * forms share this so a wrong passphrase reads the same whichever step caught
 * it, and an account whose key cannot be opened says so instead of claiming
 * a network error.
 */

import { type ApiErrorCode, ApiErrorResponse } from "@/lib/api/errors";
import { WrongPassphraseError } from "@/lib/crypto/key-wrap";
import { MissingKeyWrapError } from "@/lib/transport/web-key";

export function unlockErrorCode(err: unknown): ApiErrorCode {
  if (err instanceof ApiErrorResponse) return err.code;
  if (err instanceof WrongPassphraseError) return "not_authenticated";
  if (err instanceof MissingKeyWrapError) return "no_key_wrap";
  return "server_error";
}

/** Shown when an account has notes but no key the web can open. */
export const NO_KEY_WRAP_COPY =
  "This account's notes were saved without a key this app can open, so they can't be shown here.";
