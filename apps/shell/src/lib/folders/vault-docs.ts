/**
 * The account's sealed documents: the declared folders and the access rules.
 *
 * Each is sealed under the content key, bound to its name, and stored as one
 * versioned blob. These functions only turn the decrypted bytes into values
 * and back, refusing anything malformed rather than half-reading it.
 */

import type { Access, Folder, FolderSetting, RootProposals, RuleKind } from "@/lib/api/types";
import { isApprovalSecret } from "@/lib/bridge-approval";
import { canonicalPublicKey } from "@/lib/crypto/bridge";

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

/** The document whole, once its version and its list `field` check out. */
function readRaw(bytes: Uint8Array, field: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new VaultDocError(`the ${field} document is not JSON`);
  }
  if (!isRecord(raw) || raw.v !== DOC_VERSION || !Array.isArray(raw[field])) {
    throw new VaultDocError(`the ${field} document is in a format this app does not read`);
  }
  return raw;
}

function readDoc(bytes: Uint8Array, field: string): ReadonlyArray<unknown> {
  return readRaw(bytes, field)[field] as ReadonlyArray<unknown>;
}

export function encodeFolders(folders: ReadonlyArray<Folder>): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      v: DOC_VERSION,
      folders: folders.map((f) => ({
        folder_path: f.folder_path,
        deleted_at: f.deleted_at,
        ...(f.trashed_rules?.length ? { trashed_rules: f.trashed_rules } : {}),
      })),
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
    const trashed =
      f.trashed_rules === undefined
        ? {}
        : {
            trashed_rules: (Array.isArray(f.trashed_rules) ? f.trashed_rules : [null]).map(
              readRule,
            ),
          };
    return { folder_path: f.folder_path, deleted_at: f.deleted_at, ...trashed };
  });
}

/** The rules and the root proposals setting, which travel in one document. */
export type RulesDoc = {
  readonly rules: ReadonlyArray<FolderSetting>;
  readonly rootProposals: RootProposals;
};

/** The rules, and the setting beside them: both copies of the rules carry it, the
 *  bridges' too, since a bridge decides where an agent may propose. */
export function encodeRules(
  rules: ReadonlyArray<FolderSetting>,
  rootProposals: RootProposals = "allow",
): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      v: DOC_VERSION,
      rules: rules.map((r) => ({ folder_path: r.folder_path, kind: r.kind, access: r.access })),
      root_proposals: rootProposals,
    }),
  );
}

const ROOT_PROPOSALS: ReadonlySet<string> = new Set<RootProposals>(["allow", "block"]);

function readRule(r: unknown): FolderSetting {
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
}

export function decodeRules(bytes: Uint8Array): ReadonlyArray<FolderSetting> {
  return decodeRulesDoc(bytes).rules;
}

/** The rules and the setting beside them. A document from before the setting
 *  has none, which allows them. */
export function decodeRulesDoc(bytes: Uint8Array): RulesDoc {
  const raw = readRaw(bytes, "rules");
  const rules = (raw.rules as ReadonlyArray<unknown>).map(readRule);
  const root = raw.root_proposals;
  if (root !== undefined && (typeof root !== "string" || !ROOT_PROPOSALS.has(root))) {
    throw new VaultDocError("the rules document's root proposals setting is malformed");
  }
  return { rules, rootProposals: (root as RootProposals | undefined) ?? "allow" };
}

/** One bridge this account approved: its id, the key this page approved, and the
 *  approval secret it gave this browser, which every wrap for it is tagged with. */
export type BridgePin = {
  readonly bridge_id: string;
  readonly key: string;
  readonly auth: string;
};

/**
 * The bridges this account approved, and the highest shared key version it has
 * used. Sealed under the content key: the server cannot add a pin of its own to
 * the list a rotation wraps for, or report an older version and have new shared
 * notes sealed under a key a revoked bridge still holds.
 */
export type BridgesDoc = {
  readonly sharedKeyVersion: number;
  readonly pins: ReadonlyArray<BridgePin>;
  /** Proposals already waiting under an older key when the key last moved: nothing
   *  else may be under one, on an honest server (spec 166). */
  readonly heldOver?: ReadonlySet<string>;
};

export const EMPTY_BRIDGES: BridgesDoc = { sharedKeyVersion: 1, pins: [] };

/** The document's own version: 1 held bare keys and 2 pins with no approval secret,
 *  and each is read as having no pins. */
const BRIDGES_DOC_VERSION = 3;

export function encodeBridges(doc: BridgesDoc): Uint8Array {
  const byId = new Map(doc.pins.map((p) => [p.bridge_id, p]));
  return encoder.encode(
    JSON.stringify({
      v: BRIDGES_DOC_VERSION,
      shared_key_version: doc.sharedKeyVersion,
      pins: [...byId.values()].map(({ bridge_id, key, auth }) => ({ bridge_id, key, auth })),
      ...(doc.heldOver?.size ? { held_over: [...doc.heldOver].sort() } : {}),
    }),
  );
}

const isPin = (v: unknown): v is BridgePin =>
  isRecord(v) &&
  typeof v.bridge_id === "string" &&
  typeof v.key === "string" &&
  typeof v.auth === "string" &&
  isApprovalSecret(v.auth);

export function decodeBridges(bytes: Uint8Array): BridgesDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new VaultDocError("the bridges document is not JSON");
  }
  const malformed = new VaultDocError("the bridges document is malformed");
  if (!isRecord(raw)) throw malformed;
  const sharedKeyVersion = raw.shared_key_version;
  if (
    typeof sharedKeyVersion !== "number" ||
    !Number.isInteger(sharedKeyVersion) ||
    sharedKeyVersion < 1
  ) {
    throw malformed;
  }
  // From before pins named a bridge, or before they held its approval secret.
  // Pre-launch, so replaced and not migrated: its version still holds the floor, and
  // the next pin write replaces it. A bridge it listed is not pinned, so a rotation
  // refuses it until the person disconnects it and approves it again.
  if (raw.v === 1 || raw.v === 2) return { sharedKeyVersion, pins: [] };
  if (raw.v !== BRIDGES_DOC_VERSION || !Array.isArray(raw.pins) || !raw.pins.every(isPin)) {
    throw malformed;
  }
  const heldOver = raw.held_over ?? [];
  if (!Array.isArray(heldOver) || !heldOver.every((id) => typeof id === "string")) throw malformed;
  return {
    sharedKeyVersion,
    heldOver: new Set<string>(heldOver),
    pins: raw.pins.map(({ bridge_id, key, auth }) => ({
      bridge_id,
      key: canonicalPublicKey(key),
      auth,
    })),
  };
}
