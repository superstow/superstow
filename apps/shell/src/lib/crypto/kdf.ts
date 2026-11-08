/**
 * Argon2id key derivation for the auth flow.
 *
 * Two derivations from the user's passphrase:
 *   - `deriveKek` — the 32 byte key-encryption key (KEK). It unwraps the
 *     account's random content key (see `key-wrap.ts`) and never encrypts
 *     notes itself. Held only for the moment of unwrapping; never persisted.
 *   - `computePassphraseHash` — derived through the same Argon2id but with
 *     a domain-separation tweak so the value the server sees can't be used
 *     as the KEK. Sent over the wire to authenticate.
 *
 * The Argon2id implementation lives in `superstow-crypto` (Rust) and runs in
 * the browser via its wasm build, so the client and the server share one
 * implementation and the same domain-separation secrets. The functions keep
 * their async signatures (the wasm module initialises on import) so callers
 * are unchanged.
 *
 * KDF parameters (m=19456 KiB is roughly 19 MiB, t=2, p=1) are OWASP's
 * lower-bound recommendation for Argon2id. Stored alongside each account as
 * JSON in `kdf_params` so future tuning doesn't break old accounts.
 */

import {
  computePassphraseHash as wasmComputePassphraseHash,
  deriveKek as wasmDeriveKek,
} from "superstow-crypto-wasm";
import type { KdfParams } from "@/lib/api/types";

const SALT_LENGTH_BYTES = 16;

/**
 * The weakest parameters this client will hash a passphrase under.
 *
 * The parameters come from the server (`login-params` is unauthenticated, by
 * necessity: the client needs the salt before it can prove anything). A
 * server that served `t=1, m=8` would get back a passphrase hash it could
 * crack offline in moments, and from the passphrase derive the content key —
 * the one thing the server must never be able to do. So the client refuses
 * to work below the floor it signs accounts up with, whatever it is told.
 */
export const KDF_FLOOR = { m: 19456, t: 2, p: 1 } as const;

/** Thrown when the server hands back parameters weaker than `KDF_FLOOR`. */
export class WeakKdfParamsError extends Error {
  constructor(detail: string) {
    super(`refusing to derive under weak key-derivation parameters (${detail})`);
    this.name = "WeakKdfParamsError";
  }
}

function assertKdfFloor(params: KdfParams): void {
  if (params.algorithm !== "argon2id")
    throw new WeakKdfParamsError(`algorithm ${params.algorithm}`);
  if (params.m < KDF_FLOOR.m) throw new WeakKdfParamsError(`m=${params.m}`);
  if (params.t < KDF_FLOOR.t) throw new WeakKdfParamsError(`t=${params.t}`);
  if (params.p < KDF_FLOOR.p) throw new WeakKdfParamsError(`p=${params.p}`);
  let saltBytes: number;
  try {
    saltBytes = base64ToBytes(params.salt).length;
  } catch {
    throw new WeakKdfParamsError("salt is not base64");
  }
  if (saltBytes < SALT_LENGTH_BYTES) throw new WeakKdfParamsError(`salt of ${saltBytes} bytes`);
}

/** Generate a fresh `KdfParams` with a random salt. */
export function defaultKdfParams(): KdfParams {
  const saltBytes = new Uint8Array(SALT_LENGTH_BYTES);
  crypto.getRandomValues(saltBytes);
  return {
    algorithm: "argon2id",
    v: 19,
    t: 2,
    m: 19456,
    p: 1,
    salt: bytesToBase64(saltBytes),
  };
}

/**
 * Derive the 32 byte key-encryption key from a passphrase + KDF params.
 * Not the content key: it only ever opens or seals a key wrap. The caller
 * should zero it once the wrap is done.
 */
export async function deriveKek(passphrase: string, params: KdfParams): Promise<Uint8Array> {
  assertKdfFloor(params);
  return wasmDeriveKek(passphrase, params.salt, params.t, params.m, params.p);
}

/**
 * Compute the passphrase-hash the server stores for login verification.
 * Domain-separated from the KEK via Argon2id's `secret` parameter
 * so the wire value is useless for decrypting vault content even if the
 * server were compromised.
 */
export async function computePassphraseHash(
  passphrase: string,
  params: KdfParams,
): Promise<string> {
  assertKdfFloor(params);
  return wasmComputePassphraseHash(passphrase, params.salt, params.t, params.m, params.p);
}

/* ─────────────────────── Byte helpers (shared) ─────────────────────── */

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
