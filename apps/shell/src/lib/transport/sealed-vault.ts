/**
 * The web transport's view of the vault's metadata, sealed on the server.
 *
 * The server stores each note's path, frontmatter and structure as one sealed
 * blob, and the declared folders and access rules as two sealed documents. It
 * cannot read any of them, so everything it used to do with them happens here:
 * decrypting the list, planning folder moves and deletes, and keeping each
 * note's effective access level in step with the rules.
 *
 * Every write goes through `commit`, which sends one batch naming the version
 * of everything it read. If another tab or device changed any of it, the
 * server refuses the whole batch; `mutate` re-reads and plans again, so the
 * change lands against what is actually there or not at all.
 *
 * Lives inside `lib/transport`, beside the only other holder of the content
 * key, and receives the key through a thunk so it never keeps a copy.
 */

import type { createApiClient } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type {
  Access,
  BatchResponse,
  Folder,
  FolderSetting,
  NoteChange,
  NoteMetadata,
  NoteRecord,
  VaultDocName,
  VaultDocWrite,
} from "@/lib/api/types";
import {
  adForBridgeWrap,
  adForNoteMeta,
  adForSnapshot,
  adForVaultDoc,
  decodePublicKey,
  decryptEnvelope,
  encryptEnvelope,
  sealForBridge,
  sharedKeyFor,
} from "@/lib/crypto";
import { accessChanges, PlanError, pruneExpiredFolders, rulesForBridges } from "@/lib/folders/plan";
import { nearestRule, resolveAccess, rulesFrom } from "@/lib/folders/sharing";
import {
  type BridgesDoc,
  decodeBridges,
  decodeFolders,
  decodeRules,
  EMPTY_BRIDGES,
  encodeBridges,
  encodeFolders,
  encodeRules,
  VaultDocError,
} from "@/lib/folders/vault-docs";
import {
  checkMeta,
  decodeMeta,
  EMPTY_META,
  encodeMeta,
  MetaError,
  type NoteMeta,
} from "@/lib/notes/sealed-meta";
import { eachLimited } from "@/lib/notes/search";
import { coalesce } from "./coalesce";

type ApiClient = ReturnType<typeof createApiClient>;

/** A listed note with its metadata opened. */
export type OpenNote = {
  readonly record: NoteRecord;
  readonly meta: NoteMeta;
};

/** Everything a plan can see. Read-only: a plan returns what to change. */
export type VaultState = {
  readonly notes: ReadonlyMap<string, OpenNote>;
  readonly folders: ReadonlyArray<Folder>;
  readonly rules: ReadonlyArray<FolderSetting>;
};

/** One note's part of a mutation. */
export type NoteEdit = {
  readonly noteId: string;
  readonly meta?: NoteMeta;
  readonly trashed?: boolean;
  readonly purge?: boolean;
  /** The person keeps a note a bridge filed outside a trusted folder: write
   *  its level and stop holding it. */
  readonly keep?: boolean;
};

/** What a plan asks for. Absent documents are left as they are. */
export type Mutation = {
  readonly notes?: ReadonlyArray<NoteEdit>;
  readonly folders?: ReadonlyArray<Folder>;
  readonly rules?: ReadonlyArray<FolderSetting>;
  /** Move to the next shared key, re-wrapped for these bridges (every one
   *  that remains). Every shared note is re-sealed in the same batch. */
  readonly rotation?: { readonly bridges: ReadonlyArray<RemainingBridge> };
  /** Rewrite the pinned bridge keys (the sealed `bridges` document). */
  readonly bridges?: BridgesDoc;
  /** The rule the person just set to shared or trusted: notes it decides
   *  take its level, even where the rules already said so. */
  readonly shares?: { readonly key: string; readonly kind: FolderSetting["kind"] };
};

/** A live note a bridge filed whose level this browser has not yet written.
 *  The server files a note that way only when a bridge's auto-accepted
 *  proposal creates it, on the bridge's word for where it lives. */
function awaitsConfirm(record: NoteRecord): boolean {
  return (
    record.origin !== undefined && record.level_confirmed === false && record.deleted_at === null
  );
}

const RANK: Readonly<Record<Access, number>> = { private: 0, shared: 1, trusted: 2 };

/** Whether `to` opens a note to agents more than `from` (unknown: private). */
const raises = (from: Access | undefined, to: Access) => RANK[to] > RANK[from ?? "private"];

/** How many times a refused batch is re-planned before giving up. Each retry
 *  means another writer landed in between; three in a row is not contention
 *  a person can see, it is something wrong. */
const MAX_ATTEMPTS = 3;

/** A plan that seals under a shared key while this page owes a rotation:
 *  rotate, then plan again. */
class RotationFirst extends Error {}

/** Turn a refusal from the planner or the codec into the error envelope the
 *  interface already shows, so a "folder already exists" reads the same as
 *  it did when the server decided it. */
export function asApiError(err: unknown): unknown {
  if (err instanceof PlanError) {
    const status = err.code === "conflict" ? 409 : err.code === "not_found" ? 404 : 400;
    const code = err.code === "invalid" ? "invalid_input" : err.code;
    return new ApiErrorResponse(status, { code, message: err.message });
  }
  if (err instanceof MetaError || err instanceof VaultDocError) {
    return new ApiErrorResponse(400, { code: "invalid_input", message: err.message });
  }
  return err;
}

const isStale = (err: unknown) => err instanceof ApiErrorResponse && err.status === 409;
const rotationOwed = (err: unknown) =>
  err instanceof ApiErrorResponse && err.details?.rotation_owed === true;

/** How many note bodies a re-seal fetches at once. */
const RESEAL_CONCURRENCY = 6;

export interface SealedVaultDeps {
  readonly api: ApiClient;
  /** The content key; throws when locked. Never stored here. */
  readonly getKey: () => Uint8Array;
  /** The account the key belongs to: a bridge's wrap is bound to it. */
  readonly getAccountId?: () => string | null;
  readonly now?: () => Date;
  /** Called for each note this tab's own batch re-sealed under another key,
   *  once it has landed. */
  readonly onResealed?: (noteId: string) => void;
}

/** What a rotation needs about each bridge that remains. */
export type RemainingBridge = { readonly bridge_id: string; readonly public_key: string };

export function createSealedVault({
  api,
  getKey,
  getAccountId = () => null,
  now = () => new Date(),
  onResealed = () => {},
}: SealedVaultDeps) {
  let notes = new Map<string, OpenNote>();
  let notesLoaded = false;
  type Doc<T> = { version: number; value: T };
  let folders: Doc<ReadonlyArray<Folder>> = { version: 0, value: [] };
  let rules: Doc<ReadonlyArray<FolderSetting>> = { version: 0, value: [] };
  let sharedRulesVersion = 0;
  let bridgesDoc: Doc<BridgesDoc> = { version: 0, value: EMPTY_BRIDGES };
  let docsLoaded = false;
  // The shared key version shared notes are sealed under now. Read with the
  // documents; bumped by a rotation.
  let sharedVersion = 1;
  // Derived shared keys, by version. Derivation is cheap, but a list opens
  // every shared note, so they are kept until lock.
  const sharedKeys = new Map<number, Uint8Array>();
  // Keys of bridges revoked since the page loaded. Never wrapped for again,
  // whatever the server lists or the pinned list it serves back. Kept across
  // a lock: a public key is not a secret, and a revoke is not undone by one.
  const revokedKeys = new Set<string>();
  // The account whose revoke rotation did not finish, so nothing is sealed
  // under a shared key until it does, whether or not the server says a
  // rotation is owed. Kept across a lock, for this page only.
  let rotationOwedFor: string | null = null;
  // Notes whose head this tab could not open to take back from agents. Each
  // stays at its level and key, out of every batch's level and key changes,
  // until the person removes it; the review queue shows it as unreadable.
  const unopenable = new Set<string>();

  /* ─────────────────────────── keys ─────────────────────────── */

  /** The key a record names: 0 the content key, n shared key version n. */
  function keyFor(sealKey: number): Uint8Array {
    const content = getKey();
    if (sealKey === 0) return content;
    let key = sharedKeys.get(sealKey);
    if (!key) {
      key = sharedKeyFor(content, sealKey);
      sharedKeys.set(sealKey, key);
    }
    return key;
  }

  /** The key a note at `level` must be sealed under, at shared version `v`. */
  const sealFor = (level: Access, v: number) => (level === "private" ? 0 : v);

  /* ─────────────────────────── sealing ─────────────────────────── */

  function sealMeta(noteId: string, meta: NoteMeta, sealKey: number): string {
    return encryptEnvelope(encodeMeta(meta), keyFor(sealKey), adForNoteMeta(noteId));
  }

  function openMeta(record: NoteRecord): NoteMeta {
    if (record.meta === null) return EMPTY_META;
    return decodeMeta(
      decryptEnvelope(record.meta, keyFor(record.seal_key ?? 0), adForNoteMeta(record.note_id)),
    );
  }

  function sealDoc(name: VaultDocName, bytes: Uint8Array, sealKey = 0): string {
    return encryptEnvelope(bytes, keyFor(sealKey), adForVaultDoc(name));
  }

  function openDoc(name: VaultDocName, payload: string): Uint8Array {
    return decryptEnvelope(payload, getKey(), adForVaultDoc(name));
  }

  /* ─────────────────────────── reading ─────────────────────────── */

  /**
   * Re-read every note. A note whose sealed bytes and key have not changed
   * keeps its opened metadata, so a refresh decrypts only what moved. A key
   * the server names is taken only once the metadata opens under it.
   *
   * A record that will not open (tampered, or sealed under another key) is
   * left out rather than shown with an empty title: an empty title would be
   * the server choosing what the note is called.
   */
  async function refreshNotes(): Promise<void> {
    const records = await api.notes.list({ include_deleted: true });
    const next = new Map<string, OpenNote>();
    for (const record of records) {
      const prev = notes.get(record.note_id);
      if (prev && prev.record.meta === record.meta && prev.record.seal_key === record.seal_key) {
        next.set(record.note_id, { record, meta: prev.meta });
        continue;
      }
      try {
        next.set(record.note_id, { record, meta: openMeta(record) });
      } catch {
        // Skipped. It reappears if a later write makes it readable.
      }
    }
    notes = next;
    notesLoaded = true;
  }

  async function refreshDocs(): Promise<void> {
    // The notes too, the first time: the check below reads the keys they
    // name, and after an unlock nothing may have been listed yet.
    const [docs, account] = await Promise.all([
      api.vaultDocs.list(),
      api.account.get(),
      notesLoaded ? undefined : readNotes(),
    ]);
    let nextFolders: Doc<ReadonlyArray<Folder>> = { version: 0, value: [] };
    let nextRules: Doc<ReadonlyArray<FolderSetting>> = { version: 0, value: [] };
    let nextShared = 0;
    let nextBridges: Doc<BridgesDoc> = { version: 0, value: EMPTY_BRIDGES };
    for (const doc of docs) {
      if (doc.name === "folders") {
        nextFolders = {
          version: doc.version,
          value: decodeFolders(openDoc("folders", doc.payload)),
        };
      } else if (doc.name === "access_rules") {
        nextRules = {
          version: doc.version,
          value: decodeRules(openDoc("access_rules", doc.payload)),
        };
      } else if (doc.name === "shared_rules") {
        nextShared = doc.version;
      } else if (doc.name === "bridges") {
        nextBridges = {
          version: doc.version,
          value: decodeBridges(openDoc("bridges", doc.payload)),
        };
      }
    }
    const reported = account.shared_key_version ?? 1;
    // The server says which shared key is current; this account's own sealed
    // record says the highest it has used. Lower means a rollback: sealing
    // under it would hand new notes to a bridge that was revoked. Nor below
    // what this session already held (1 after a lock), the bridges document
    // it read before, or a key a listed note is sealed under: a server that
    // restores the documents rarely restores every note row with them.
    let named = 0;
    for (const { record } of notes.values()) named = Math.max(named, record.seal_key ?? 0);
    const floor = Math.max(
      nextBridges.value.sharedKeyVersion,
      sharedVersion,
      bridgesDoc.value.sharedKeyVersion,
      named,
    );
    // Every write that moves the key writes the document with it, in the same
    // batch, so a document behind the reported key is a replay: its pins may
    // name a bridge revoked since, and the next rotation would wrap for it.
    if (reported < floor || nextBridges.value.sharedKeyVersion < reported) {
      throw new VaultDocError(
        "The server reported an older shared key than this account has used. Nothing was changed.",
      );
    }
    bridgesDoc = nextBridges;
    folders = nextFolders;
    rules = nextRules;
    sharedRulesVersion = nextShared;
    sharedVersion = reported;
    docsLoaded = true;
  }

  // Plain reads share runs (see coalesce). Writes, and the re-read after a
  // refused write, call refreshNotes/refreshDocs directly: they must see the
  // state as it is now, not join a read that is already on its way.
  const readNotes = coalesce(refreshNotes);
  const readDocs = coalesce(refreshDocs);

  async function ensureLoaded(fresh: boolean): Promise<void> {
    await Promise.all([
      fresh ? refreshNotes() : notesLoaded ? undefined : readNotes(),
      fresh ? refreshDocs() : docsLoaded ? undefined : readDocs(),
    ]);
  }

  function toMetadata({ record, meta }: OpenNote): NoteMetadata {
    return {
      note_id: record.note_id,
      path: meta.path,
      frontmatter: meta.frontmatter,
      structure: meta.structure,
      created_at: record.created_at,
      updated_at: record.updated_at,
      deleted_at: record.deleted_at,
      ...(record.origin ? { origin: record.origin } : {}),
      ...(awaitsConfirm(record) && resolveAccess(meta.path, rulesFrom(rules.value)) !== "trusted"
        ? { landed_outside_trusted: true as const }
        : {}),
      ...(unopenable.has(record.note_id) ? { unreadable: true as const } : {}),
    };
  }

  function state(): VaultState {
    return { notes, folders: folders.value, rules: rules.value };
  }

  /* ─────────────────────────── writing ─────────────────────────── */

  /**
   * A note's head body, re-sealed under `sealKey` against the head it was read
   * from, or none for a placeholder with no body yet.
   */
  async function resealHead(
    noteId: string,
    sealKey: number,
  ): Promise<NoteChange["snapshot"] | null> {
    const snap = await api.notes.get(noteId);
    if (snap.note_id !== noteId) return null;
    if (snap.ciphertext === "") return undefined;
    let body: Uint8Array;
    try {
      body = decryptEnvelope(
        snap.ciphertext,
        keyFor(snap.seal_key ?? 0),
        adForSnapshot(noteId, snap.snapshot_id),
      );
    } catch {
      // A body this tab cannot open cannot be moved to another key.
      return null;
    }
    const snapshot_id = crypto.randomUUID();
    return {
      snapshot_id,
      payload: encryptEnvelope(body, keyFor(sealKey), adForSnapshot(noteId, snapshot_id)),
      previous_snapshot_id: snap.snapshot_id,
    };
  }

  /**
   * Send one mutation as one batch. It carries, besides the mutation itself:
   *
   * - the access level of every note whose level the change moves (a path
   *   change, a rule change), so the level the server enforces never lags the
   *   rules that decide it;
   * - a re-seal of every live note whose key no longer fits its level: a note
   *   becoming shared moves to the shared key so a bridge can open it, and one
   *   becoming private moves back to the content key so none can;
   * - the rules bridges see, re-sealed, whenever the rules or the key change.
   */
  async function commit(m: Mutation): Promise<BatchResponse | null> {
    const nextRules = m.rules ?? rules.value;
    const targetVersion = m.rotation ? sharedVersion + 1 : sharedVersion;
    const edits = new Map((m.notes ?? []).map((e) => [e.noteId, e]));

    // Where each note will be once this lands, for the access recompute.
    const projected = [...notes.values()]
      .filter(({ record }) => !edits.get(record.note_id)?.purge)
      .map(({ record, meta }) => ({
        note_id: record.note_id,
        path: edits.get(record.note_id)?.meta?.path ?? meta.path,
        deleted_at: record.deleted_at,
        access: record.access,
      }));
    const levels = new Map(accessChanges(projected, nextRules));

    // Only a change the person made to this note's place moves it toward
    // agents: a move to where the rules give another level, rules that give
    // it another level, setting the rule that decides it, or bringing it back
    // from the trash. Anything else (a list's access check, an unrelated
    // edit, a rename, a rule on another folder) only ever moves notes toward
    // private, so rules the server served from an older copy cannot share a
    // note on their own.
    const rulesBefore = rulesFrom(rules.value);
    const rulesAfter = m.rules ? rulesFrom(m.rules) : undefined;
    const mayShare = (id: string) => {
      const note = notes.get(id);
      if (!note) return false;
      const edit = edits.get(id);
      const from = note.meta.path;
      const to = edit?.meta?.path ?? from;
      if (edit?.trashed === false && note.record.deleted_at !== null) return true;
      if (resolveAccess(to, rulesAfter ?? rulesBefore) !== resolveAccess(from, rulesBefore)) {
        return true;
      }
      if (rulesAfter === undefined || m.shares === undefined || to === null) return false;
      const decides = nearestRule(to, rulesAfter);
      return decides?.folderPath === m.shares.key && decides.kind === m.shares.kind;
    };
    for (const [id, level] of [...levels]) {
      if (raises(notes.get(id)?.record.access, level) && !mayShare(id)) levels.delete(id);
    }

    // A note a bridge filed waits for this browser to confirm its level. One
    // the rules make trusted is confirmed by writing its level, even when it
    // already agrees. One they do not stays held for the person, who sees it
    // in the review queue, until they keep it: moving it off trusted says so
    // rather than settling it.
    const held = new Set<string>();
    for (const { record } of notes.values()) {
      const edit = edits.get(record.note_id);
      if (!awaitsConfirm(record) || edit?.purge) continue;
      const level = levels.get(record.note_id) ?? record.access;
      if (level !== "trusted" && !edit?.keep) {
        if (levels.has(record.note_id)) held.add(record.note_id);
      } else if (!edit?.trashed) {
        levels.set(record.note_id, level);
      }
    }

    // Live notes (after this change) whose key does not fit their level, with
    // their heads re-sealed. A head that will not open keeps its note where it
    // is, at its current level: failing to share it is safe, sharing a note
    // under the wrong key is not possible, and one broken note must not block
    // every other change.
    const reseal = new Map<string, number>();
    const resealed = new Map<string, NoteChange["snapshot"]>();
    for (const { record } of notes.values()) {
      const edit = edits.get(record.note_id);
      if (edit?.purge) continue;
      const live = edit?.trashed === undefined ? record.deleted_at === null : !edit.trashed;
      if (!live) continue;
      const want = sealFor(levels.get(record.note_id) ?? record.access, targetVersion);
      const have = record.seal_key ?? 0;
      // Never from the content key to a shared one unasked, whatever level
      // the server lists the note at.
      if (have === 0 && want !== 0 && !mayShare(record.note_id)) continue;
      if (have !== want) reseal.set(record.note_id, want);
    }
    await eachLimited([...reseal], RESEAL_CONCURRENCY, async ([id, want]) => {
      const snap = await resealHead(id, want);
      if (snap !== null) {
        unopenable.delete(id);
        resealed.set(id, snap);
        return;
      }
      const current = notes.get(id);
      const path = current?.meta.path ?? id;
      // A rotation must move every shared note, or the old key keeps working;
      // the server refuses one that leaves a note behind. Removing the note
      // lets it finish, and private work goes on meanwhile.
      if (m.rotation) {
        throw new PlanError(
          "invalid",
          `"${path}" could not be opened to move it to the new key. Remove it or try again.`,
        );
      }
      // A note a bridge filed that cannot be taken back stays at its level and
      // key, shown as unreadable in the review queue, rather than blocking
      // every other change: the server refuses a private note under a shared
      // key, and the bridges already held what it holds. Nothing new is
      // sealed for it under a shared key (`mayBodySealUnder`). Keeping it
      // would settle it unread, so that alone is refused.
      if (want === 0 && current && awaitsConfirm(current.record)) {
        unopenable.add(id);
        if (edits.get(id)?.keep) {
          throw new PlanError(
            "invalid",
            `"${path}" could not be opened, so it cannot be kept where it is. Remove it instead.`,
          );
        }
        reseal.delete(id);
        levels.delete(id);
        return;
      }
      // Any other note would stay readable to bridges while showing as
      // private. Say so. Failing to share a note is safe.
      if (want === 0) {
        throw new PlanError(
          "invalid",
          `"${path}" could not be opened to take it back from agents. Nothing was changed.`,
        );
      }
      reseal.delete(id);
      levels.delete(id);
    });

    const changes: NoteChange[] = [];
    // Whether this batch seals anything new under a shared key: not while a
    // rotation is owed, since the revoked bridge holds that key.
    let sealsShared = false;
    for (const id of new Set([...edits.keys(), ...levels.keys(), ...reseal.keys()])) {
      const current = notes.get(id);
      if (!current) throw new PlanError("not_found", "note not found");
      const edit = edits.get(id);
      const expected_version = current.record.meta_version;
      if (edit?.purge) {
        changes.push({ note_id: id, expected_version, purge: true });
        continue;
      }
      const newKey = reseal.get(id);
      const sealKey = newKey ?? current.record.seal_key ?? 0;
      const meta = edit?.meta ?? (newKey !== undefined ? current.meta : undefined);
      if ((meta && sealKey !== 0) || (newKey ?? 0) !== 0) sealsShared = true;
      changes.push({
        note_id: id,
        expected_version,
        ...(meta ? { meta: sealMeta(id, meta, sealKey) } : {}),
        ...(levels.has(id)
          ? { access: levels.get(id), ...(held.has(id) ? { level_confirmed: false } : {}) }
          : {}),
        ...(edit?.trashed !== undefined ? { trashed: edit.trashed } : {}),
        ...(newKey !== undefined ? { seal_key: newKey, snapshot: resealed.get(id) } : {}),
      });
    }

    const docs: VaultDocWrite[] = [];
    if (m.folders) {
      const value = pruneExpiredFolders(m.folders, now());
      docs.push({
        name: "folders",
        payload: sealDoc("folders", encodeFolders(value)),
        expected_version: folders.version,
      });
    }
    if (m.rules) {
      docs.push({
        name: "access_rules",
        payload: sealDoc("access_rules", encodeRules(m.rules)),
        expected_version: rules.version,
      });
    }
    const remaining = m.rotation?.bridges.filter((b) => !revokedKeys.has(b.public_key));
    const nextBridges = remaining
      ? { sharedKeyVersion: targetVersion, keys: remaining.map((b) => b.public_key) }
      : m.bridges;
    if (nextBridges) {
      docs.push({
        name: "bridges",
        payload: sealDoc("bridges", encodeBridges(nextBridges)),
        expected_version: bridgesDoc.version,
      });
    }
    if (m.rules || m.rotation) {
      // Rules that only take folders away from bridges tell the old key's
      // holders nothing they could not already read: a new private
      // exception, or trusted to shared.
      const before = rulesFrom(rules.value);
      if (
        rulesForBridges(nextRules).some((r) =>
          raises(resolveAccess(r.folder_path, before), r.access),
        )
      ) {
        sealsShared = true;
      }
      // Under the shared key, so a bridge can tell where a new note may land
      // without review. Only the rules on shared and trusted folders, and the
      // exceptions inside them: no private folder outside them is named.
      // Not while a rotation is owed: the revoked bridge holds this key. The
      // rotation writes them under the next one.
      if (m.rotation || !owesRotation()) {
        docs.push({
          name: "shared_rules",
          payload: sealDoc("shared_rules", encodeRules(rulesForBridges(nextRules)), targetVersion),
          expected_version: sharedRulesVersion,
        });
      }
    }
    if (changes.length === 0 && docs.length === 0 && !m.rotation) return null;
    // Rotate first; a rotation that keeps failing still lets private work
    // through.
    if (!m.rotation && sealsShared && owesRotation()) throw new RotationFirst();

    // Levels were computed from the rules as this tab last read them. Unless
    // this batch rewrites the rules itself, it names their version, so a tab
    // holding stale rules cannot write levels the current rules would not give.
    const doc_checks =
      levels.size > 0 && !m.rules
        ? [{ name: "access_rules" as const, expected_version: rules.version }]
        : [];
    const rotation = remaining ? sealRotation(remaining, targetVersion) : undefined;
    const res = await api.notes.batch({
      notes: changes,
      docs,
      doc_checks,
      ...(rotation ? { rotation } : {}),
    });
    applyLocally(m, nextBridges, levels, held, reseal, res);
    for (const id of reseal.keys()) onResealed(id);
    if (m.rotation) {
      sharedVersion = targetVersion;
      rotationOwedFor = null;
    }
    return res;
  }

  /** The pinned keys to write back: never one revoked since the page loaded,
   *  though the server served it again. */
  const pinnedKeys = () => bridgesDoc.value.keys.filter((k) => !revokedKeys.has(k));

  /** Keys the server lists only on revoked bridges, so an unpin that failed
   *  after a revoke is made by the next write of the pinned list. Trusting
   *  the server here is safe: it can only take a key off, never put one on. */
  async function revokedOnServer(): Promise<ReadonlySet<string>> {
    const listed = await api.bridges.list();
    const active = new Set(listed.filter((b) => b.revoked_at === null).map((b) => b.public_key));
    return new Set(
      listed
        .filter((b) => b.revoked_at !== null && !active.has(b.public_key))
        .map((b) => b.public_key),
    );
  }

  /** The next shared key, sealed to each bridge that remains. */
  function sealRotation(bridges: ReadonlyArray<RemainingBridge>, version: number) {
    const accountId = getAccountId();
    if (!accountId) throw new PlanError("invalid", "the vault is locked");
    // Only to keys this account approved. The list comes from the server; a
    // key it added is refused here, so the new shared key never reaches it.
    const pinned = new Set(bridgesDoc.value.keys);
    const unknown = bridges.find((b) => !pinned.has(b.public_key));
    if (unknown) {
      throw new PlanError(
        "invalid",
        `The server listed a bridge you did not approve (${unknown.bridge_id}). The shared key was not given to it.`,
      );
    }
    const next = keyFor(version);
    return {
      shared_key_version: version,
      wraps: bridges.map((b) => {
        const pk = decodePublicKey(b.public_key);
        if (!pk) throw new PlanError("invalid", `bridge ${b.bridge_id} has a malformed key`);
        return {
          pairing_id: b.bridge_id,
          wrapped_shared_key: sealForBridge(pk, next, adForBridgeWrap(accountId, version)),
        };
      }),
    };
  }

  /** Bring the cache up to what just landed, so the next plan starts from it
   *  without another round trip. The next list replaces it with the server's
   *  own view anyway. */
  function applyLocally(
    m: Mutation,
    nextBridges: BridgesDoc | undefined,
    levels: ReadonlyMap<string, Access>,
    held: ReadonlySet<string>,
    reseal: ReadonlyMap<string, number>,
    res: BatchResponse,
  ): void {
    const stamp = now().toISOString();
    const edits = new Map((m.notes ?? []).map((e) => [e.noteId, e]));
    const next = new Map(notes);
    for (const { note_id, meta_version } of res.notes) {
      const current = next.get(note_id);
      if (!current) continue;
      if (meta_version === null) {
        next.delete(note_id);
        continue;
      }
      const edit = edits.get(note_id);
      const deleted_at =
        edit?.trashed === true
          ? (current.record.deleted_at ?? stamp)
          : edit?.trashed === false
            ? null
            : current.record.deleted_at;
      next.set(note_id, {
        record: {
          ...current.record,
          meta_version,
          access: levels.get(note_id) ?? current.record.access,
          level_confirmed: levels.has(note_id)
            ? !held.has(note_id)
            : current.record.level_confirmed,
          seal_key: reseal.get(note_id) ?? current.record.seal_key,
          // A re-seal wrote a new head this tab has no id for.
          head_snapshot_id: reseal.has(note_id) ? null : current.record.head_snapshot_id,
          deleted_at,
          // The server moves `updated_at` only when the metadata changes.
          updated_at: edit?.meta || reseal.has(note_id) ? stamp : current.record.updated_at,
        },
        meta: edit?.meta ?? current.meta,
      });
    }
    notes = next;
    for (const { name, version } of res.docs) {
      if (name === "folders" && m.folders) {
        folders = { version, value: pruneExpiredFolders(m.folders, now()) };
      }
      if (name === "access_rules" && m.rules) rules = { version, value: m.rules };
      if (name === "shared_rules") sharedRulesVersion = version;
      if (name === "bridges") bridgesDoc = { version, value: nextBridges ?? bridgesDoc.value };
    }
  }

  /**
   * Plan against the current state and commit, re-reading and re-planning when
   * another writer got there first. `fresh` re-reads before the first plan,
   * for changes whose reach depends on what exists (a folder move must see a
   * note another tab just filed there, which a version check alone would not
   * catch, because that note is not in the batch).
   */
  async function mutate(
    plan: (s: VaultState) => Mutation,
    opts: { fresh?: boolean; rotation?: boolean } = {},
  ): Promise<void> {
    try {
      await ensureLoaded(opts.fresh ?? false);
      for (let attempt = 1; ; attempt++) {
        try {
          await commit(plan(state()));
          return;
        } catch (err) {
          // Only a plan that seals under a shared key waits for the rotation.
          if (err instanceof RotationFirst && attempt < MAX_ATTEMPTS) {
            await rotateNow();
            continue;
          }
          if (!isStale(err) || attempt >= MAX_ATTEMPTS) throw err;
          // A disconnected bridge still holds the current key: rotate first,
          // then plan again.
          if (rotationOwed(err)) await rotateNow();
          await ensureLoaded(true);
        }
      }
    } catch (err) {
      throw asApiError(err);
    }
  }

  /** Whether this page owes a rotation before anything is sealed under a
   *  shared key. */
  const owesRotation = () => rotationOwedFor !== null && rotationOwedFor === getAccountId();

  /** Rotate to the next shared key for the bridges that remain. */
  async function rotateNow(): Promise<void> {
    const remaining = (await api.bridges.list())
      .filter((b) => b.revoked_at === null)
      .map((b) => ({ bridge_id: b.bridge_id, public_key: b.public_key }));
    await ensureLoaded(true);
    await commit({ rotation: { bridges: remaining } });
  }

  /** Re-send any note whose stored level is above what the rules give it,
   *  or whose key does not fit its level. A note created in one tab while
   *  another changed the rules can carry a stale level; this closes that
   *  window when the stale level is the more open one. A level below the
   *  rules waits for the person: raising it unasked would let rules the
   *  server served from an older copy share a note. */
  async function reconcileAccess(): Promise<void> {
    if (!notesLoaded) return;
    // Against the rules as they are now, never a copy that may be stale. A
    // shared read still started after this was asked for.
    await readDocs();
    const projected = [...notes.values()].map(({ record, meta }) => ({
      note_id: record.note_id,
      path: meta.path,
      deleted_at: record.deleted_at,
      access: record.access,
    }));
    // Only what `commit` would write unasked: moves toward private.
    const levels = new Map(
      [...accessChanges(projected, rules.value)].filter(
        ([id, level]) => !raises(notes.get(id)?.record.access, level),
      ),
    );
    // A bridge-filed note the rules make trusted is confirmed by writing its
    // level, though it agrees (see `commit`).
    const confirmOwed = [...notes.values()].some(
      ({ record }) =>
        awaitsConfirm(record) && (levels.get(record.note_id) ?? record.access) === "trusted",
    );
    const keysOff = [...notes.values()].some(({ record }) => {
      if (record.deleted_at !== null) return false;
      const want = sealFor(levels.get(record.note_id) ?? record.access, sharedVersion);
      const have = record.seal_key ?? 0;
      return have !== want && !(have === 0 && want !== 0);
    });
    if (levels.size === 0 && !keysOff && !confirmOwed) return;
    await mutate(() => ({}));
  }

  return {
    /** Every note, opened. Always re-reads, so another device's change shows. */
    async listNotes(opts?: { include_deleted?: boolean }): Promise<ReadonlyArray<NoteMetadata>> {
      await readNotes();
      if (!docsLoaded) await readDocs().catch(() => undefined);
      void reconcileAccess().catch(() => undefined);
      const all = [...notes.values()]
        .sort((a, b) => b.record.updated_at.localeCompare(a.record.updated_at))
        .map(toMetadata);
      return opts?.include_deleted ? all : all.filter((n) => n.deleted_at === null);
    },

    /** One opened note from the cache, after a list. */
    peek(noteId: string): NoteMetadata | null {
      const n = notes.get(noteId);
      return n ? toMetadata(n) : null;
    },

    async listFolders(opts?: { include_deleted?: boolean }): Promise<ReadonlyArray<Folder>> {
      await readDocs();
      return opts?.include_deleted ? folders.value : folders.value.filter((f) => !f.deleted_at);
    },

    async listRules(): Promise<ReadonlyArray<FolderSetting>> {
      await readDocs();
      return rules.value;
    },

    mutate,

    /**
     * The sealed fields for a new note: its metadata, the access level its
     * folder's rules give it, and the rules' version, which the server checks
     * so a level from stale rules is refused rather than stored. Re-reads the
     * rules first; checked before anything is sent.
     */
    async sealNew(
      noteId: string,
      meta: NoteMeta,
    ): Promise<{ meta: string; access: Access; rules_version: number; seal_key: number }> {
      try {
        checkMeta(meta);
        await refreshDocs();
        let access = resolveAccess(meta.path, rulesFrom(rules.value));
        if (access !== "private" && owesRotation()) {
          // The rotation re-reads the rules, and the request names their
          // version, so the level must come from them too.
          await rotateNow();
          access = resolveAccess(meta.path, rulesFrom(rules.value));
        }
        const seal_key = sealFor(access, sharedVersion);
        return {
          meta: sealMeta(noteId, meta, seal_key),
          access,
          rules_version: rules.version,
          seal_key,
        };
      } catch (err) {
        throw asApiError(err);
      }
    },

    /**
     * The note's head snapshot as this tab last saw it, or null when it does
     * not know (not listed yet, a placeholder, or just re-sealed). A body
     * read at this snapshot is the current body. Snapshot ids are never
     * reused, so a head that moves away and back (an undo) still names the
     * body it holds.
     */
    headOf(noteId: string): string | null {
      return notes.get(noteId)?.record.head_snapshot_id ?? null;
    },

    /** Record a head this tab moved itself (the server does not echo a tab's
     *  own writes), or forget it (`null`) after a change it cannot see. */
    setHead(noteId: string, snapshotId: string | null): void {
      const current = notes.get(noteId);
      if (!current) return;
      notes = new Map(notes).set(noteId, {
        ...current,
        record: { ...current.record, head_snapshot_id: snapshotId },
      });
    },

    /**
     * Whether `sealKey` is exactly the key the note's own sharing rules give
     * it now: the content key (0) for a private note, the current shared key
     * for a shared or trusted one. Read against freshly loaded rules and key
     * version. Guards a key the server names, so a server cannot talk this
     * tab into sealing a body where a bridge, or a revoked one, could open it.
     */
    async allowsSealKey(noteId: string, sealKey: number): Promise<boolean> {
      await refreshDocs();
      const note = notes.get(noteId);
      if (!note) return false;
      const level = resolveAccess(note.meta.path, rulesFrom(rules.value));
      return sealKey === sealFor(level, sharedVersion);
    },

    /**
     * Whether a body last under `fromKey` may be sealed under `sealKey`, by
     * what this session already holds, with no request in between: never a
     * shared key older than the one in use, and never from the content key to
     * a shared one. Only a sharing change moves a note onto a shared key, and
     * that goes through `commit`, not a body save or an accept. Nor a shared
     * key for a note this tab could not take back from agents.
     */
    mayBodySealUnder(noteId: string, sealKey: number, fromKey: number): boolean {
      if (sealKey === 0) return true;
      return fromKey !== 0 && sealKey >= sharedVersion && !unopenable.has(noteId);
    },

    /** The key a note's body must be sealed under now (0 when unknown). */
    sealKeyOf(noteId: string): number {
      return notes.get(noteId)?.record.seal_key ?? 0;
    },

    /** Seal a note body under `sealKey`, bound to the note and a new snapshot. */
    sealBody(noteId: string, body: string, sealKey: number) {
      const snapshotId = crypto.randomUUID();
      const ciphertext = encryptEnvelope(
        new TextEncoder().encode(body),
        keyFor(sealKey),
        adForSnapshot(noteId, snapshotId),
      );
      return { snapshotId, ciphertext };
    },

    /** Open a snapshot with the key it names. */
    openBody(noteId: string, snapshotId: string, ciphertext: string, sealKey: number): Uint8Array {
      return decryptEnvelope(ciphertext, keyFor(sealKey), adForSnapshot(noteId, snapshotId));
    },

    /** Open something a bridge sealed under shared key version `sealKey`. */
    openShared(ciphertext: string, ad: Uint8Array, sealKey: number): Uint8Array {
      return decryptEnvelope(ciphertext, keyFor(sealKey), ad);
    },

    /** The current shared key version, read with the documents. */
    async sharedKeyVersion(): Promise<number> {
      await ensureLoaded(false);
      return sharedVersion;
    },

    /** The current shared key, sealed to a bridge being approved. */
    async wrapForBridge(publicKey: Uint8Array): Promise<{ wrapped: string; version: number }> {
      await refreshDocs();
      const accountId = getAccountId();
      if (!accountId) throw new PlanError("invalid", "the vault is locked");
      return {
        wrapped: sealForBridge(
          publicKey,
          keyFor(sharedVersion),
          adForBridgeWrap(accountId, sharedVersion),
        ),
        version: sharedVersion,
      };
    },

    /**
     * After revoking a bridge: move every shared note to the next shared key
     * and re-wrap it for the bridges that remain, in one batch. What the
     * revoked bridge holds opens nothing written after.
     */
    async rotate(remaining: ReadonlyArray<RemainingBridge>): Promise<void> {
      await mutate(() => ({ rotation: { bridges: remaining } }), {
        fresh: true,
        rotation: true,
      });
    },

    /** Record that a revoke landed, before anything that can fail after it:
     *  until a rotation does, nothing is sealed under a shared key, whatever
     *  the server says. */
    oweRotation(): void {
      rotationOwedFor = getAccountId();
    },

    /** Finish a rotation a failed revoke left owed, before a body is sealed
     *  under `sealKey`. A body under the content key goes through anyway. */
    async settleRotation(sealKey: number): Promise<void> {
      if (sealKey === 0 || !owesRotation()) return;
      try {
        await rotateNow();
      } catch (err) {
        throw asApiError(err);
      }
    },

    /** Record a bridge's public key as approved, before the shared key is
     *  sealed to it: only pinned keys are ever wrapped for at rotation. */
    async pinBridgeKey(publicKey: string): Promise<void> {
      revokedKeys.delete(publicKey);
      const gone = await revokedOnServer();
      await mutate(
        () => ({
          bridges: {
            sharedKeyVersion: Math.max(sharedVersion, bridgesDoc.value.sharedKeyVersion),
            keys: [...pinnedKeys().filter((k) => !gone.has(k)), publicKey],
          },
        }),
        { fresh: true },
      );
    },

    /** Drop a revoked bridge's key from the pinned list, so no later rotation
     *  wraps for it, whatever the server goes on listing. Returns whether the
     *  key was already revoked on this page: a later failure then leaves it
     *  revoked, since only an approve un-revokes a key. */
    async unpinBridgeKey(publicKey: string): Promise<boolean> {
      const already = revokedKeys.has(publicKey);
      revokedKeys.add(publicKey);
      try {
        const gone = await revokedOnServer();
        await mutate(
          () => ({
            bridges: {
              sharedKeyVersion: Math.max(sharedVersion, bridgesDoc.value.sharedKeyVersion),
              keys: pinnedKeys().filter((k) => !gone.has(k)),
            },
          }),
          { fresh: true },
        );
        return already;
      } catch (err) {
        // Nothing was revoked: the bridge stays connected and in rotations.
        if (!already) revokedKeys.delete(publicKey);
        throw err;
      }
    },

    /** A just-created note, so the next plan can see it before a re-list. */
    remember(record: NoteRecord, meta: NoteMeta): void {
      notes = new Map(notes).set(record.note_id, { record, meta });
    },

    /** Forget everything opened. Called on lock. */
    clear(): void {
      for (const key of sharedKeys.values()) key.fill(0);
      sharedKeys.clear();
      unopenable.clear();
      sharedVersion = 1;
      sharedRulesVersion = 0;
      bridgesDoc = { version: 0, value: EMPTY_BRIDGES };
      notes = new Map();
      notesLoaded = false;
      folders = { version: 0, value: [] };
      rules = { version: 0, value: [] };
      docsLoaded = false;
    },
  };
}

export type SealedVault = ReturnType<typeof createSealedVault>;
