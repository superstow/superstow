/**
 * The browser's half of connecting a bridge: deriving the shared key,
 * checking a bridge's code against its public key, and sealing the shared key
 * to it. The bridge holds the other half (its secret key); the server only
 * relays.
 *
 * Every function wraps the Rust implementation compiled to wasm, so the bytes
 * match what the bridge and the server tests compute.
 */

import { bridgeFingerprint, deriveSharedKey, sealSharedKeyToBridge } from "superstow-crypto-wasm";

const textEncoder = new TextEncoder();

/** Shared key version `version` (1 and up), derived from the content key. */
export function sharedKeyFor(contentKey: Uint8Array, version: number): Uint8Array {
  return deriveSharedKey(contentKey, version);
}

/** The `XXXXX-XXXXX` code a bridge shows, computed from its public key. */
export function fingerprintOf(publicKey: Uint8Array): string {
  return bridgeFingerprint(publicKey);
}

/**
 * Seal a shared key so only the holder of `publicKey`'s secret can open it, with a
 * tag that holder can check against the approval secret it gave this browser, over
 * the account, the version and the key.
 */
export function sealSharedKeyForBridge(
  publicKey: Uint8Array,
  sharedKey: Uint8Array,
  accountId: string,
  version: number,
  approvalSecret: string,
): string {
  return sealSharedKeyToBridge(publicKey, sharedKey, accountId, version, approvalSecret);
}

/** AD for a proposal's sealed metadata: `UTF-8(proposal_id) ‖ 0x0D`. */
export function adForProposalMeta(proposalId: string): Uint8Array {
  const id = textEncoder.encode(proposalId);
  const out = new Uint8Array(id.length + 1);
  out.set(id, 0);
  out[id.length] = 0x0d;
  return out;
}

/** Decode a base64url public key (no padding) to its 32 bytes, or null. */
export function decodePublicKey(b64url: string): Uint8Array | null {
  try {
    const b64 = b64url.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    if (bin.length !== 32) return null;
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * A public key's one spelling here. `decodePublicKey` also takes padding, the
 * other base64 alphabet and stray low bits, so two different strings can be one
 * key, and a key is compared as a string (a pin, W4). Left as it is if it is not a key.
 */
export function canonicalPublicKey(b64url: string): string {
  const pk = decodePublicKey(b64url);
  if (pk === null) return b64url;
  return btoa(String.fromCharCode(...pk))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * The id of the note accepting a new-note proposal makes: one per proposal, so
 * a retry from any tab, after a lock or a reload, finds that note rather than
 * making a second. Derived from the content key, which bridges and the server do
 * not hold, so neither can file a note under it before the first try makes one.
 * After that the id can be seen, and the accept refuses a row a bridge filed.
 */
export async function noteIdForProposal(
  contentKey: Uint8Array,
  proposalId: string,
): Promise<string> {
  const key = await crypto.subtle.importKey("raw", contentKey as BufferSource, "HKDF", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: textEncoder.encode(`superstow accepted note v1\0${proposalId}`),
    },
    key,
    128,
  );
  const hex = Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, "0")).join("");
  return `note_${hex}`;
}
