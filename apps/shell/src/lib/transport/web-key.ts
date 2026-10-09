/**
 * Opening a web account's content key, and making one for an account that
 * has none yet.
 *
 * Kept apart from the transport so the decision table is testable with plain
 * fakes:
 *
 * | Account has                         | Result                                   |
 * |-------------------------------------|------------------------------------------|
 * | a passphrase door                   | derive the KEK, unwrap, return the key   |
 * | no door and no notes                | unfinished signup: make a key and a door |
 * | no door but notes                   | refuse (a fresh key would orphan them)   |
 * | doors, none of them passphrase      | refuse (nothing the web can open)        |
 *
 * The third row cannot happen through the app; it is guarded because the
 * alternative, quietly minting a fresh key, would make every existing note
 * unreadable while appearing to work.
 */

import { ApiErrorResponse } from "@/lib/api/errors";
import type { CreateKeyWrapRequest, KdfParams, KeyWrap } from "@/lib/api/types";
import { deriveKek } from "@/lib/crypto/kdf";
import { generateContentKey, unwrapContentKey, wrapContentKey } from "@/lib/crypto/key-wrap";

/** The account has notes but no way to open them from the web. */
export class MissingKeyWrapError extends Error {
  constructor() {
    super(
      "This account's notes were saved without a recoverable key, so they cannot be opened here.",
    );
    this.name = "MissingKeyWrapError";
  }
}

export interface WebKeyDeps {
  listWraps(): Promise<ReadonlyArray<KeyWrap>>;
  createPassphraseWrap(body: CreateKeyWrapRequest): Promise<void>;
  /** Whether the account holds any note, live or trashed. */
  hasNotes(): Promise<boolean>;
}

export interface WebKeySecret {
  readonly passphrase: string;
  readonly accountId: string;
  /** The account's login KDF parameters; a first door is made under these. */
  readonly kdfParams: KdfParams;
}

/** Attempts at uploading a first door before giving up for this sign-in. */
const CREATE_ATTEMPTS = 3;

function isConflict(err: unknown): boolean {
  return err instanceof ApiErrorResponse && err.status === 409;
}

/** Worth trying again: the network, or the server having a bad moment. A
 *  4xx is an answer, and asking again gets the same one. */
function isTransient(err: unknown): boolean {
  return !(err instanceof ApiErrorResponse) || err.status >= 500;
}

async function unwrapDoor(door: KeyWrap, secret: WebKeySecret): Promise<Uint8Array> {
  // The door's own parameters, not the login's: after a passphrase change on
  // another device the two are the same, but the wrap is the authority.
  const kek = await deriveKek(secret.passphrase, door.kdf_params);
  try {
    return unwrapContentKey(door.wrapped_key, kek, secret.accountId);
  } finally {
    kek.fill(0);
  }
}

/**
 * Return the account's content key. The caller owns the returned bytes and
 * must zero them when done.
 */
export async function openContentKey(deps: WebKeyDeps, secret: WebKeySecret): Promise<Uint8Array> {
  const wraps = await deps.listWraps();
  const door = wraps.find((w) => w.method === "passphrase");
  if (door) return unwrapDoor(door, secret);
  if (wraps.length > 0 || (await deps.hasNotes())) throw new MissingKeyWrapError();

  // An unfinished signup: the account exists but its door never landed.
  const key = generateContentKey();
  const kek = await deriveKek(secret.passphrase, secret.kdfParams);
  let body: CreateKeyWrapRequest;
  try {
    body = {
      wrapped_key: wrapContentKey(key, kek, secret.accountId),
      kdf_params: secret.kdfParams,
    };
  } catch (err) {
    key.fill(0);
    throw err;
  } finally {
    kek.fill(0);
  }

  for (let attempt = 1; ; attempt++) {
    try {
      await deps.createPassphraseWrap(body);
      return key;
    } catch (err) {
      if (isConflict(err)) {
        // Another tab finished the signup first. Its door is the one that
        // counts; open that instead of keeping a key nothing stores.
        key.fill(0);
        const winner = (await deps.listWraps()).find((w) => w.method === "passphrase");
        if (!winner) throw err;
        return unwrapDoor(winner, secret);
      }
      if (attempt >= CREATE_ATTEMPTS || !isTransient(err)) {
        key.fill(0);
        throw err;
      }
    }
  }
}
