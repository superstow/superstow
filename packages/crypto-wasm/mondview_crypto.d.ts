/* tslint:disable */
/* eslint-disable */

/**
 * Compute the hex passphrase hash. Mirrors `computePassphraseHash` in `kdf.ts`.
 */
export function computePassphraseHash(passphrase: string, salt_b64: string, t: number, m: number, p: number): string;

/**
 * Decrypt an envelope. Mirrors `decryptEnvelope` in `envelope.ts`; the thrown
 * error's message is the `EnvelopeErrorCode`.
 */
export function decryptEnvelope(envelope_b64: string, key: Uint8Array, ad: Uint8Array): Uint8Array;

/**
 * Derive the 32 byte content key. Mirrors `deriveContentKey` in `kdf.ts`.
 */
export function deriveContentKey(passphrase: string, salt_b64: string, t: number, m: number, p: number): Uint8Array;

/**
 * Encrypt an envelope. Mirrors `encryptEnvelope` in `envelope.ts`.
 */
export function encryptEnvelope(plaintext: Uint8Array, key: Uint8Array, ad: Uint8Array): string;
