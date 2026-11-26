import type { NoteMetadata, NoteStructure } from "@/lib/api/types";
import { maxPlainBytes, sealedLength } from "@/lib/crypto/envelope-size";
import { serialiseMeta } from "./sealed-meta";

/**
 * The most one note can store, as the server counts it: the length of the
 * sealed, encoded envelope. These mirror the engine's `MAX_SNAPSHOT_BYTES`
 * (a body) and `MAX_META_BYTES` (path and frontmatter), and a test holds them
 * to the engine's source. Encryption and base64 grow a note by about a third,
 * so a body holds a little over 6 MB of text.
 *
 * Nothing here is sent anywhere. It lets the import say up front what the
 * server would refuse, rather than failing note by note at the end, and keeps
 * the editor from sending a write the server would refuse.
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

/**
 * The record a structure write to `note` would seal, if the server would
 * refuse it as too large, or `null`. A note's structure grows with its text
 * (each paragraph keeps its normalised text and an id), so a long note's can
 * pass the metadata limit while its body is well within its own.
 *
 * Built from the note as listed, which is the record the transport seals for a
 * note that is not in the trash, so this measures the bytes it would send.
 */
export function structureOverLimit(note: NoteMetadata, structure: NoteStructure): OverLimit | null {
  return metaOverLimit(
    serialiseMeta({
      path: note.path,
      frontmatter: note.frontmatter,
      structure,
      ...(note.unfiled_name ? { unfiled_name: note.unfiled_name } : {}),
      ...(note.imported ? { imported: true } : {}),
    }),
  );
}

/** "7.0 MB" or "420 KB", for telling a person how big something is. */
export function formatSize(bytes: number): string {
  const mb = 1024 * 1024;
  return bytes >= mb ? `${(bytes / mb).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}
