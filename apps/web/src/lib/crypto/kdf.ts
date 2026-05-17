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
 * Both calls are async. hash-wasm dynamically imports the WASM blob the
 * first time `argon2id` is called.
 *
 * KDF parameters (m=19456 KiB ≈ 19 MiB, t=2, p=1) are OWASP's lower-bound
 * recommendation for Argon2id and roughly 300-600ms on mid-range hardware.
 * Stored alongside each account as JSON in `kdf_params` so future tuning
 * doesn't break old accounts.
 */

import { argon2id } from "hash-wasm";
import type { KdfParams } from "@/lib/api/types";

const SALT_LENGTH_BYTES = 16;
const OUTPUT_LENGTH_BYTES = 32;

/**
 * Two derivations share the same passphrase + salt; they're distinguished
 * by Argon2id's `secret` parameter (RFC 9106 §3.1). Same KDF + same salt +
 * different `secret` → independent outputs, with no reliance on
 * string-encoded prefixes that could in principle collide with passphrase
 * content.
 */
const SECRET_CONTENT_KEY = new TextEncoder().encode("mondview:content-key:v1");
const SECRET_PASSPHRASE_HASH = new TextEncoder().encode("mondview:passphrase-hash:v1");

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
 * Derive the 32-byte content key from a passphrase + stored KDF params.
 * Returns raw bytes; caller may wrap in CryptoKey via WebCrypto subtle.
 */
export async function deriveContentKey(passphrase: string, params: KdfParams): Promise<Uint8Array> {
  const hex = await runArgon2(passphrase, params, SECRET_CONTENT_KEY);
  return hexToBytes(hex);
}

/**
 * Compute the passphrase-hash the server stores for login verification.
 * Domain-separated from the content key via Argon2id's `secret` parameter
 * so the wire value is useless for decrypting vault content even if the
 * server were compromised.
 */
export function computePassphraseHash(passphrase: string, params: KdfParams): Promise<string> {
  return runArgon2(passphrase, params, SECRET_PASSPHRASE_HASH);
}

function runArgon2(password: string, params: KdfParams, secret: Uint8Array): Promise<string> {
  return argon2id({
    password,
    salt: base64ToBytes(params.salt),
    secret,
    parallelism: params.p,
    iterations: params.t,
    memorySize: params.m,
    hashLength: OUTPUT_LENGTH_BYTES,
    outputType: "hex",
  });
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

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
