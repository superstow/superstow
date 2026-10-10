/**
 * The account's sealed documents: the declared folders and the access rules.
 *
 * Each is sealed under the content key, bound to its name, and stored as one
 * versioned blob. These functions only turn the decrypted bytes into values
 * and back, refusing anything malformed rather than half-reading it.
 */

import type { Access, Folder, FolderSetting, RuleKind } from "@/lib/api/types";

export type VaultDocName = "folders" | "access_rules" | "shared_rules" | "bridges";

const DOC_VERSION = 1;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class VaultDocError extends Error {
  override readonly name = "VaultDocError";
}

const ACCESS: ReadonlySet<string> = new Set<Access>(["private", "shared", "trusted"]);
const KINDS: ReadonlySet<string> = new Set<RuleKind>(["folder", "file"]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function readDoc(bytes: Uint8Array, field: string): ReadonlyArray<unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new VaultDocError(`the ${field} document is not JSON`);
  }
  if (!isRecord(raw) || raw.v !== DOC_VERSION || !Array.isArray(raw[field])) {
    throw new VaultDocError(`the ${field} document is in a format this app does not read`);
  }
  return raw[field] as ReadonlyArray<unknown>;
}

export function encodeFolders(folders: ReadonlyArray<Folder>): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      v: DOC_VERSION,
      folders: folders.map((f) => ({ folder_path: f.folder_path, deleted_at: f.deleted_at })),
    }),
  );
}

export function decodeFolders(bytes: Uint8Array): ReadonlyArray<Folder> {
  return readDoc(bytes, "folders").map((f) => {
    if (
      !isRecord(f) ||
      typeof f.folder_path !== "string" ||
      (f.deleted_at !== null && typeof f.deleted_at !== "string")
    ) {
      throw new VaultDocError("a folder entry is malformed");
    }
    return { folder_path: f.folder_path, deleted_at: f.deleted_at };
  });
}

export function encodeRules(rules: ReadonlyArray<FolderSetting>): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      v: DOC_VERSION,
      rules: rules.map((r) => ({ folder_path: r.folder_path, kind: r.kind, access: r.access })),
    }),
  );
}

export function decodeRules(bytes: Uint8Array): ReadonlyArray<FolderSetting> {
  return readDoc(bytes, "rules").map((r) => {
    if (
      !isRecord(r) ||
      typeof r.folder_path !== "string" ||
      typeof r.access !== "string" ||
      !ACCESS.has(r.access) ||
      typeof r.kind !== "string" ||
      !KINDS.has(r.kind)
    ) {
      throw new VaultDocError("an access rule is malformed");
    }
    return { folder_path: r.folder_path, access: r.access as Access, kind: r.kind as RuleKind };
  });
}

/**
 * The bridges this account approved, by public key, and the highest shared key
 * version it has used. Sealed under the content key: the server cannot add a
 * key of its own to the list a rotation wraps for, or report an older version
 * and have new shared notes sealed under a key a revoked bridge still holds.
 */
export type BridgesDoc = {
  readonly sharedKeyVersion: number;
  readonly keys: ReadonlyArray<string>;
};

export const EMPTY_BRIDGES: BridgesDoc = { sharedKeyVersion: 1, keys: [] };

export function encodeBridges(doc: BridgesDoc): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      v: DOC_VERSION,
      shared_key_version: doc.sharedKeyVersion,
      keys: [...new Set(doc.keys)],
    }),
  );
}

export function decodeBridges(bytes: Uint8Array): BridgesDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new VaultDocError("the bridges document is not JSON");
  }
  if (
    !isRecord(raw) ||
    raw.v !== DOC_VERSION ||
    typeof raw.shared_key_version !== "number" ||
    !Number.isInteger(raw.shared_key_version) ||
    raw.shared_key_version < 1 ||
    !Array.isArray(raw.keys) ||
    !raw.keys.every((k) => typeof k === "string")
  ) {
    throw new VaultDocError("the bridges document is malformed");
  }
  return { sharedKeyVersion: raw.shared_key_version, keys: raw.keys as string[] };
}
