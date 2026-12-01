import { maxPlainBytes, sealedLength } from "@/lib/crypto/envelope-size";

/**
 * The most one note can store, as the server counts it: the length of the
 * sealed, encoded envelope. These mirror the engine's `MAX_SNAPSHOT_BYTES`
 * (a body) and `MAX_META_BYTES` (path and frontmatter), and a test holds them
 * to the engine's source. Encryption and base64 grow a note by about a third,
 * so a body holds a little over 6 MB of text.
 *
 * Nothing here is sent anywhere. It lets the import say up front what the
 * server would refuse, rather than failing note by note at the end.
 */
export const BODY_SEALED_MAX = 8 * 1024 * 1024;
export const META_SEALED_MAX = 512 * 1024;

/** Room for the longest associated data a note's envelopes carry (its id and a
 *  snapshot id). Measured at 62 bytes; the slack keeps the check on the safe
 *  side of the server's, never past it. */
const AD_BOUND = 128;

/** Plain bytes over a limit, and the most that limit holds. */
export type OverLimit = { readonly bytes: number; readonly max: number };

function over(bytes: number, sealedMax: number): OverLimit | null {
  return sealedLength(bytes, AD_BOUND) > sealedMax
    ? { bytes, max: maxPlainBytes(sealedMax, AD_BOUND) }
    : null;
}

/** A body the server would refuse as too large, or `null`. */
export function bodyOverLimit(body: string): OverLimit | null {
  return over(new TextEncoder().encode(body).length, BODY_SEALED_MAX);
}

/** Metadata (as `serialiseMeta` writes it) the server would refuse, or `null`. */
export function metaOverLimit(serialised: Uint8Array): OverLimit | null {
  return over(serialised.length, META_SEALED_MAX);
}

/** "7.0 MB" or "420 KB", for telling a person how big something is. */
export function formatSize(bytes: number): string {
  const mb = 1024 * 1024;
  return bytes >= mb ? `${(bytes / mb).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}
