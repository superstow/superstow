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
  Frontmatter,
  NoteChange,
  NoteMetadata,
  NoteRecord,
  VaultDocName,
  VaultDocWrite,
} from "@/lib/api/types";
import { adForNoteMeta, adForVaultDoc, decryptEnvelope, encryptEnvelope } from "@/lib/crypto";
import { accessChanges, PlanError, pruneExpiredFolders } from "@/lib/folders/plan";
import { resolveAccess, rulesFrom } from "@/lib/folders/sharing";
import {
  decodeFolders,
  decodeRules,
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
};

/** What a plan asks for. Absent documents are left as they are. */
export type Mutation = {
  readonly notes?: ReadonlyArray<NoteEdit>;
  readonly folders?: ReadonlyArray<Folder>;
  readonly rules?: ReadonlyArray<FolderSetting>;
};

/** How many times a refused batch is re-planned before giving up. Each retry
 *  means another writer landed in between; three in a row is not contention
 *  a person can see, it is something wrong. */
const MAX_ATTEMPTS = 3;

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

export interface SealedVaultDeps {
  readonly api: ApiClient;
  /** The content key; throws when locked. Never stored here. */
  readonly getKey: () => Uint8Array;
  readonly now?: () => Date;
}

export function createSealedVault({ api, getKey, now = () => new Date() }: SealedVaultDeps) {
  let notes = new Map<string, OpenNote>();
  let notesLoaded = false;
  type Doc<T> = { version: number; value: T };
  let folders: Doc<ReadonlyArray<Folder>> = { version: 0, value: [] };
  let rules: Doc<ReadonlyArray<FolderSetting>> = { version: 0, value: [] };
  let docsLoaded = false;

  /* ─────────────────────────── sealing ─────────────────────────── */

  function sealMeta(noteId: string, meta: NoteMeta): string {
    return encryptEnvelope(encodeMeta(meta), getKey(), adForNoteMeta(noteId));
  }

  function openMeta(record: NoteRecord): NoteMeta {
    if (record.meta === null) return EMPTY_META;
    return decodeMeta(decryptEnvelope(record.meta, getKey(), adForNoteMeta(record.note_id)));
  }

  function sealDoc(name: VaultDocName, bytes: Uint8Array): string {
    return encryptEnvelope(bytes, getKey(), adForVaultDoc(name));
  }

  function openDoc(name: VaultDocName, payload: string): Uint8Array {
    return decryptEnvelope(payload, getKey(), adForVaultDoc(name));
  }

  /* ─────────────────────────── reading ─────────────────────────── */

  /**
   * Re-read every note. A note whose sealed bytes have not changed keeps its
   * opened metadata, so a refresh decrypts only what moved.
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
      if (prev && prev.record.meta === record.meta) {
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
    const docs = await api.vaultDocs.list();
    let nextFolders: Doc<ReadonlyArray<Folder>> = { version: 0, value: [] };
    let nextRules: Doc<ReadonlyArray<FolderSetting>> = { version: 0, value: [] };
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
      }
    }
    folders = nextFolders;
    rules = nextRules;
    docsLoaded = true;
  }

  async function ensureLoaded(fresh: boolean): Promise<void> {
    await Promise.all([
      fresh || !notesLoaded ? refreshNotes() : undefined,
      fresh || !docsLoaded ? refreshDocs() : undefined,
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
    };
  }

  function state(): VaultState {
    return { notes, folders: folders.value, rules: rules.value };
  }

  /* ─────────────────────────── writing ─────────────────────────── */

  /**
   * Send one mutation as one batch. Adds the access level of every note whose
   * level the change moves (a path change, a rule change), so the level the
   * server enforces never lags the rules that decide it.
   */
  async function commit(m: Mutation): Promise<BatchResponse | null> {
    const nextRules = m.rules ?? rules.value;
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
    const levels = accessChanges(projected, nextRules);

    const changes: NoteChange[] = [];
    for (const id of new Set([...edits.keys(), ...levels.keys()])) {
      const current = notes.get(id);
      if (!current) throw new PlanError("not_found", "note not found");
      const edit = edits.get(id);
      const expected_version = current.record.meta_version;
      if (edit?.purge) {
        changes.push({ note_id: id, expected_version, purge: true });
        continue;
      }
      changes.push({
        note_id: id,
        expected_version,
        ...(edit?.meta ? { meta: sealMeta(id, edit.meta) } : {}),
        ...(levels.has(id) ? { access: levels.get(id) } : {}),
        ...(edit?.trashed !== undefined ? { trashed: edit.trashed } : {}),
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
    if (changes.length === 0 && docs.length === 0) return null;

    // Levels were computed from the rules as this tab last read them. Unless
    // this batch rewrites the rules itself, it names their version, so a tab
    // holding stale rules cannot write levels the current rules would not give.
    const doc_checks =
      levels.size > 0 && !m.rules
        ? [{ name: "access_rules" as const, expected_version: rules.version }]
        : [];
    const res = await api.notes.batch({ notes: changes, docs, doc_checks });
    applyLocally(m, levels, res);
    return res;
  }

  /** Bring the cache up to what just landed, so the next plan starts from it
   *  without another round trip. The next list replaces it with the server's
   *  own view anyway. */
  function applyLocally(
    m: Mutation,
    levels: ReadonlyMap<string, Access>,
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
          deleted_at,
          // The server moves `updated_at` only when the metadata changes.
          updated_at: edit?.meta ? stamp : current.record.updated_at,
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
    opts: { fresh?: boolean } = {},
  ): Promise<void> {
    try {
      await ensureLoaded(opts.fresh ?? false);
      for (let attempt = 1; ; attempt++) {
        try {
          await commit(plan(state()));
          return;
        } catch (err) {
          if (!isStale(err) || attempt >= MAX_ATTEMPTS) throw err;
          await ensureLoaded(true);
        }
      }
    } catch (err) {
      throw asApiError(err);
    }
  }

  /** Re-send any note whose stored level disagrees with the rules. A note
   *  created in one tab while another changed the rules can carry a stale
   *  level; this is what makes that window close by itself. */
  async function reconcileAccess(): Promise<void> {
    if (!notesLoaded) return;
    // Against the rules as they are now, never a copy that may be stale.
    await refreshDocs();
    const projected = [...notes.values()].map(({ record, meta }) => ({
      note_id: record.note_id,
      path: meta.path,
      deleted_at: record.deleted_at,
      access: record.access,
    }));
    if (accessChanges(projected, rules.value).size === 0) return;
    await mutate(() => ({}));
  }

  return {
    /** Every note, opened. Always re-reads, so another device's change shows. */
    async listNotes(opts?: { include_deleted?: boolean }): Promise<ReadonlyArray<NoteMetadata>> {
      await refreshNotes();
      if (!docsLoaded) await refreshDocs().catch(() => undefined);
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
      await refreshDocs();
      return opts?.include_deleted ? folders.value : folders.value.filter((f) => !f.deleted_at);
    },

    async listRules(): Promise<ReadonlyArray<FolderSetting>> {
      await refreshDocs();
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
    ): Promise<{ meta: string; access: Access; rules_version: number }> {
      try {
        checkMeta(meta);
        await refreshDocs();
        return {
          meta: sealMeta(noteId, meta),
          access: resolveAccess(meta.path, rulesFrom(rules.value)),
          rules_version: rules.version,
        };
      } catch (err) {
        throw asApiError(err);
      }
    },

    /** A just-created note, so the next plan can see it before a re-list. */
    remember(record: NoteRecord, meta: NoteMeta): void {
      notes = new Map(notes).set(record.note_id, { record, meta });
    },

    /**
     * Seal metadata written before sealing existed, once. Reads what the server
     * still holds in the clear, seals it into the notes and documents, and
     * asks the server to drop the rest. Safe to run on every unlock: a sealed
     * account has nothing to upgrade.
     */
    async upgradeLegacy(): Promise<{ readonly sealed: number; readonly repaired: number }> {
      const legacy = await api.account.legacyMetadata();
      const total = legacy.notes.length + legacy.folders.length + legacy.rules.length;
      if (total === 0) return { sealed: 0, repaired: 0 };
      let repaired = 0;
      await mutate(
        (s) => {
          repaired = 0;
          // Only notes still unsealed: a retry must not put back a path the
          // person changed after the first attempt.
          const notesToSeal = legacy.notes
            .filter((n) => s.notes.get(n.note_id)?.record.meta === null)
            .map((n) => {
              const { meta, changed } = repairMeta({
                path: n.path,
                frontmatter: n.frontmatter,
                structure: n.structure,
              });
              if (changed) repaired++;
              return { noteId: n.note_id, meta };
            });
          // Legacy folders and rules merge only into documents that do not
          // exist yet. Once sealed ones exist they are the truth: merging again
          // would bring back a rule the person has since removed.
          return {
            notes: notesToSeal,
            ...(folders.version === 0 ? { folders: [...s.folders, ...legacy.folders] } : {}),
            ...(rules.version === 0 ? { rules: dedupeRules([...s.rules, ...legacy.rules]) } : {}),
          };
        },
        { fresh: true },
      );
      await api.account.clearLegacyMetadata();
      return { sealed: total, repaired };
    },

    /** Forget everything opened. Called on lock. */
    clear(): void {
      notes = new Map();
      notesLoaded = false;
      folders = { version: 0, value: [] };
      rules = { version: 0, value: [] };
      docsLoaded = false;
    },
  };
}

export type SealedVault = ReturnType<typeof createSealedVault>;

/**
 * Make legacy metadata sealable. Older builds stored paths and frontmatter the
 * current rules refuse (types, nested values); one such note must not stop the
 * whole vault from being sealed. A bad path becomes unfiled, and a bad
 * frontmatter key or value is dropped, keeping everything else.
 */
export function repairMeta(meta: NoteMeta): { meta: NoteMeta; changed: boolean } {
  try {
    checkMeta(meta);
    return { meta, changed: false };
  } catch {
    // Repaired below.
  }
  let path = meta.path;
  try {
    checkMeta({ ...EMPTY_META, path });
  } catch {
    path = null;
  }
  const frontmatter: Record<string, Frontmatter[string]> = {};
  for (const [key, value] of Object.entries(meta.frontmatter)) {
    try {
      checkMeta({ ...EMPTY_META, frontmatter: { [key]: value } });
      frontmatter[key] = value;
    } catch {
      // Dropped.
    }
  }
  return { meta: { path, frontmatter, structure: meta.structure }, changed: true };
}

/** One rule per key: the first wins, as the server's primary key did. */
function dedupeRules(rules: ReadonlyArray<FolderSetting>): ReadonlyArray<FolderSetting> {
  const seen = new Set<string>();
  return rules.filter((r) => (seen.has(r.folder_path) ? false : (seen.add(r.folder_path), true)));
}
