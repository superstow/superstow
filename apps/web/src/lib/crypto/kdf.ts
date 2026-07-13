/**
 * Argon2id key derivation for the auth flow.
 *
 * Two derivations from the user's passphrase:
 *   - `deriveContentKey` — 32 bytes used to wrap/unwrap the per-account
 *     content key. Lives in module memory only; never persisted.
 *   - `computePassphraseHash` — derived through the same Argon2id but with
 *     a domain-separation tweak so the value the server sees can't be used
 *     as the content key. Sent over the wire to authenticate.
 *
 * The Argon2id implementation lives in `mondview-crypto` (Rust) and runs in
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
  deriveContentKey as wasmDeriveContentKey,
} from "mondview-crypto-wasm";
import type { KdfParams } from "@/lib/api/types";

const SALT_LENGTH_BYTES = 16;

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
 * Derive the 32 byte content key from a passphrase + stored KDF params.
 * Returns raw bytes; caller may wrap in CryptoKey via WebCrypto subtle.
 */
export async function deriveContentKey(passphrase: string, params: KdfParams): Promise<Uint8Array> {
  return wasmDeriveContentKey(passphrase, params.salt, params.t, params.m, params.p);
}

/**
 * Compute the passphrase-hash the server stores for login verification.
 * Domain-separated from the content key via Argon2id's `secret` parameter
 * so the wire value is useless for decrypting vault content even if the
 * server were compromised.
 */
export async function computePassphraseHash(
  passphrase: string,
  params: KdfParams,
): Promise<string> {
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
