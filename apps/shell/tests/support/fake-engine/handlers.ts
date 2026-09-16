/**
 * The command layer of the fake engine: one handler per Tauri command,
 * modelling the semantics of the Rust side.
 *
 * Two rules keep this honest:
 *
 * 1. Wire shapes match the Rust command layer exactly — snake_case where the
 *    Rust structs are plain (`NoteMetadata`, `ProposalWire`, `McpPairing`),
 *    camelCase where they opt in (`DecryptedSnapshot`, `ReindexReport`,
 *    `Draft`, `vault_status`). The desktop rollout's worst bugs were precisely
 *    these mismatches; the fake reproducing them is the point.
 *
 * 2. Failures reject in the Rust command layer's shape —
 *    `{ code, message, details? }` — never HTTP-shaped, so the real
 *    `toTransportError` translation is exercised on every suite run.
 *
 * Events are published to the in-memory realtime bus with no origin client,
 * the way the engine emits domain events for every write.
 */

import { isAgentReadable } from "@/lib/folders/sharing";
import { publish } from "@/lib/realtime/bus";
import {
  type FakeFolderSetting,
  type FakeNote,
  type FakeProposal,
  mintId,
  nowIso,
  store,
} from "./store";

/**
 * Build a rejection in the shape the IPC seam's `toTransportError` classifies
 * on: a plain `{ code, message, details? }` object, exactly what the Rust
 * command layer serialises. Not an Error subclass — the real wire value
 * isn't one either.
 */
function rejection(code: string, message: string, details?: Record<string, unknown>): never {
  throw { code, message, ...(details !== undefined ? { details } : {}) };
}

function locked(): never {
  rejection("locked", "the vault is locked");
}

function notFound(message: string): never {
  rejection("not_found", message);
}

function invalidInput(message: string): never {
  rejection("invalid_input", message);
}

function requireUnlocked(): void {
  if (!store.unlocked) locked();
}

/** Serialize-free wire view of a stored note (the Rust `NoteMetadata` key set). */
function noteWire(note: FakeNote) {
  return {
    note_id: note.note_id,
    type: note.type,
    path: note.path,
    frontmatter: note.frontmatter,
    structure: note.structure,
    created_at: note.created_at,
    updated_at: note.updated_at,
    deleted_at: note.deleted_at,
  };
}

function liveNote(noteId: string): FakeNote {
  const note = store.notes.get(noteId);
  if (!note || note.deleted_at !== null) notFound("note not found");
  return note;
}

function snapshotWire(note: FakeNote) {
  // DecryptedSnapshot: camelCase by Rust's serde rename.
  return {
    noteId: note.note_id,
    snapshotId: note.snapshot_id,
    opCount: note.op_count,
    body: note.body,
  };
}

/** Overwrite a note body the way a write to the file does: new snapshot, op++. */
function writeBody(note: FakeNote, body: string): void {
  note.body = body;
  note.snapshot_id = `snap-${note.note_id}-${note.op_count + 2}`;
  note.op_count += 1;
  note.updated_at = nowIso();
  publish({ type: "note.updated", note_id: note.note_id, snapshot_id: note.snapshot_id });
}

function proposalWire(proposal: FakeProposal): import("@/lib/api/types").Proposal {
  // The desktop ProposalWire: snake_case, optional fields absent rather than
  // null. Hints ride along when the propose path computed any.
  return {
    proposal_id: proposal.proposal_id,
    target_note_id: proposal.target_note_id,
    pairing_id: proposal.pairing_id,
    // The real wire carries ciphertext; the shape is what consumers see.
    body_ciphertext: "fake-sealed",
    nonce: "",
    associated_data: "",
    status: proposal.status,
    created_at: proposal.created_at,
    resolved_at: proposal.resolved_at,
    resolution_reason_ciphertext: proposal.resolution_reason_ciphertext,
    auto_accepted: proposal.auto_accepted,
    ...(proposal.type !== undefined ? { type: proposal.type } : {}),
    ...(proposal.path ? { path: proposal.path } : {}),
    ...(proposal.frontmatter !== undefined ? { frontmatter: proposal.frontmatter } : {}),
    ...(proposal.hints !== undefined ? { hints: proposal.hints } : {}),
  };
}

function resolvedProposal(proposal: FakeProposal, status: FakeProposal["status"]) {
  proposal.status = status;
  proposal.resolved_at = nowIso();
  publish({ type: "proposal.resolved", proposal: proposalWire(proposal) });
}

type Args = Record<string, unknown>;

/* ── identity ─────────────────────────────────────────────────────────── */

function createAccount(passphrase: string | null): string {
  const now = nowIso();
  const accountId = store.account_id ?? mintId("acct");
  store.vaultExists = true;
  store.account_id = accountId;
  store.passphrase = passphrase;
  store.unlocked = true;
  store.account = {
    account_id: accountId,
    status: "active",
    paid_through_at: null,
    last_login_at: now,
    created_at: now,
  };
  return accountId;
}

const identityHandlers = {
  signup(args: Args): string {
    return createAccount(String(args.passphrase ?? ""));
  },
  create_local_vault(): string {
    // A keychain vault: no passphrase is written down anywhere. But a secret
    // with nowhere to be kept could never be reopened, so the real command
    // refuses rather than creating an unreopenable vault.
    if (store.keyringBackend === "absent") {
      rejection("invalid_input", "no keyring backend");
    }
    return createAccount(null);
  },
  unlock(args: Args): string {
    if (!store.vaultExists) notFound("no vault here");
    if (store.passphrase === null || args.passphrase !== store.passphrase) {
      rejection("decrypt", "the passphrase could not unlock the vault");
    }
    store.unlocked = true;
    return store.account_id as string;
  },
  lock(): void {
    store.unlocked = false;
  },
  try_keychain_unlock(): string {
    // The real command always resolves with a route string; the frontend
    // falls through to the passphrase form on every non-automatic route.
    if (store.keychain === "error") return "prompt_backend_error";
    if (!store.vaultExists || store.passphrase !== null || store.keychain === "empty") {
      return "prompt_nothing_stored";
    }
    store.unlocked = true;
    return "automatic";
  },
  heartbeat(): boolean {
    return store.unlocked;
  },
  /**
   * Mirrors Rust, refusal included: a vault with no passphrase door cannot
   * have an idle period, because locking it would keep nobody out. A fake that
   * accepted it would let a test pass against a control the real app refuses.
   */
  set_idle_timeout(args: Args): void {
    const minutes = (args.minutes ?? null) as number | null;
    if (minutes === 0) invalidInput("the idle timeout must be at least one minute");
    if (store.passphrase === null) {
      invalidInput("this vault has no passphrase, so locking it would not keep anyone out");
    }
    store.idleLockMinutes = minutes;
  },
  vault_status() {
    return {
      hasAccount: store.vaultExists && store.account_id !== null,
      isUnlocked: store.unlocked,
      accountId: store.account_id,
      // A keychain vault has no passphrase, so locking it keeps nobody out.
      // The store has always modelled this as `passphrase: null`; Rust reads
      // the same fact out of `key_wraps`.
      hasPassphrase: store.passphrase !== null,
    };
  },
};

/* ── vault location ───────────────────────────────────────────────────── */

const vaultLocationHandlers = {
  notes_root() {
    return { path: store.notesRoot.path, chosen: store.notesRoot.chosen };
  },
  set_notes_root(args: Args): void {
    store.notesRoot = { path: String(args.path), chosen: true };
  },
  reindex_vault() {
    // The fake holds no files-on-disk distinction: everything stored is known.
    return {
      added: 0,
      changed: 0,
      moved: 0,
      removed: 0,
      known: [...store.notes.values()].filter((n) => n.deleted_at === null).length,
      skipped: 0,
      removalsWithheld: false,
    };
  },
};

/* ── notes ────────────────────────────────────────────────────────────── */

const noteHandlers = {
  list_notes(args: Args) {
    const includeDeleted = args.includeDeleted === true;
    return [...store.notes.values()]
      .filter((n) => includeDeleted || n.deleted_at === null)
      .map(noteWire);
  },

  search_notes(args: Args) {
    const query = String(args.query ?? "")
      .trim()
      .toLowerCase();
    const limit = Number(args.limit ?? 20);
    if (query === "") return [];
    const matches = [...store.notes.values()]
      .filter((n) => n.deleted_at === null)
      .filter((n) => {
        const inMeta =
          (n.path ?? "").toLowerCase().includes(query) ||
          JSON.stringify(n.frontmatter).toLowerCase().includes(query);
        // A locked vault searches metadata but never surfaces bodies.
        const inBody = store.unlocked && n.body.toLowerCase().includes(query);
        return inMeta || inBody;
      })
      .slice(0, limit)
      .map(noteWire);
    return matches;
  },

  create_note(args: Args) {
    requireUnlocked();
    const input = (args.input ?? {}) as {
      type?: string;
      body?: string | null;
      path?: string | null;
      frontmatter?: Record<string, unknown> | null;
    };
    // The store mints the id. A client-supplied id is not part of the input —
    // that field was deleted when one transport honoured it and the other
    // silently dropped it; the fake must never resurrect the trap.
    const noteId = mintId("note");
    const now = nowIso();
    const note: FakeNote = {
      note_id: noteId,
      type: input.type ?? "capture",
      path: input.path ?? `notes/${noteId}`,
      frontmatter: input.frontmatter ?? {},
      structure: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      body: input.body ?? "",
      snapshot_id: `snap-${noteId}-1`,
      op_count: 0,
    };
    store.notes.set(noteId, note);
    publish({ type: "note.updated", note_id: noteId, snapshot_id: note.snapshot_id });
    // The Rust command returns the full metadata row, not a bare id — a bare
    // id behind a metadata-typed gateway was one of the original wire defects.
    return noteWire(note);
  },

  read_body(args: Args) {
    requireUnlocked();
    return snapshotWire(liveNote(String(args.noteId)));
  },

  read_composer_body(args: Args) {
    requireUnlocked();
    return snapshotWire(liveNote(String(args.noteId)));
  },

  patch_body(args: Args) {
    requireUnlocked();
    const note = liveNote(String(args.noteId));
    const input = (args.input ?? {}) as {
      body?: string;
      previousSnapshotId?: string;
      force?: boolean;
    };
    if (!input.force && input.previousSnapshotId !== note.snapshot_id) {
      // The file moved since the reader's base: overlapping edits never merge
      // silently and never write anything. Details match the desktop command
      // layer: base/ours/theirs for the three-way choice.
      rejection("conflict", "the note changed since you opened it", {
        path: note.path,
        base: note.body,
        ours: input.body ?? "",
        theirs: note.body,
      });
    }
    writeBody(note, String(input.body ?? ""));
    return snapshotWire(note);
  },

  update_metadata(args: Args) {
    const note = store.notes.get(String(args.noteId));
    if (!note) notFound("note not found");
    if (note.deleted_at !== null) notFound("note is deleted");
    const input = (args.input ?? {}) as {
      path?: string | null;
      type?: string;
      frontmatter?: Record<string, unknown>;
      structure?: unknown;
    };
    // Tri-state path: absent leaves it, null unfiles, a value moves. Files are
    // the truth now, so "unfiled" means "given a generated name", not no name.
    if ("path" in input) {
      const from = note.path;
      note.path = input.path ?? `notes/${note.note_id}`;
      // A note's own sharing rule is keyed on its path, so a path change has to
      // carry it. Left behind, a withheld note would be silently re-exposed.
      moveFileRule(from, input.path ?? null);
    }
    if (input.type !== undefined) note.type = input.type;
    if (input.frontmatter !== undefined) note.frontmatter = input.frontmatter;
    if (input.structure !== undefined) note.structure = input.structure;
    note.updated_at = nowIso();
    publish({ type: "note.updated", note_id: note.note_id });
    return noteWire(note);
  },

  delete_note(args: Args): void {
    const note = liveNote(String(args.noteId));
    note.deleted_at = nowIso();
    publish({ type: "note.updated", note_id: note.note_id });
  },

  restore_note(args: Args) {
    const note = store.notes.get(String(args.noteId));
    if (!note) notFound("note not found");
    note.deleted_at = null;
    note.updated_at = nowIso();
    publish({ type: "note.updated", note_id: note.note_id });
    return noteWire(note);
  },

  purge_note(args: Args): void {
    if (!store.notes.delete(String(args.noteId))) notFound("note not found");
    publish({ type: "note.updated", note_id: String(args.noteId) });
  },
};

/* ── proposals ────────────────────────────────────────────────────────── */

const proposalHandlers = {
  list_proposals(args: Args) {
    const status = args.status == null ? null : String(args.status);
    // The engine's filter: "pending" and "resolved" are the only recognised
    // values; anything else — missing, empty, wrong case — means All.
    return [...store.proposals.values()]
      .filter((p) => {
        if (status === "pending") return p.status === "pending";
        if (status === "resolved") return p.status !== "pending";
        return true;
      })
      .map((p) => {
        // The stale-read verdict, derived the way the engine derives it: a
        // recorded base that is no longer the note's head. Resolved
        // proposals carry no hints; a pending one gains the hint here (not
        // in proposalWire) so resolved rows stay clean.
        const stale =
          p.status === "pending" &&
          p.target_note_id != null &&
          p.base_snapshot_id != null &&
          store.notes.get(p.target_note_id)?.snapshot_id !== p.base_snapshot_id;
        return proposalWire({
          ...p,
          hints: stale
            ? [
                ...(p.hints ?? []),
                {
                  kind: "stale_read",
                  note_id: p.target_note_id ?? "",
                  note_path: store.notes.get(p.target_note_id ?? "")?.path ?? "",
                },
              ]
            : p.hints,
        });
      });
  },

  read_proposal_body(args: Args) {
    requireUnlocked();
    const proposal = store.proposals.get(String(args.proposalId));
    if (!proposal) notFound("proposal not found");
    if (proposal.force_decrypt_error) return { decryptError: "decrypt_failed" };
    return { body: proposal.body };
  },

  accept_proposal(args: Args): string {
    requireUnlocked();
    const proposal = store.proposals.get(String(args.proposalId));
    if (!proposal) notFound("proposal not found");
    if (proposal.status !== "pending") {
      rejection("conflict", `proposal is ${proposal.status}, not pending`);
    }
    if (proposal.force_conflict_on_accept) {
      rejection("conflict", "the note changed since the proposal was written", {
        base: "",
      });
    }
    const input = (args.input ?? {}) as {
      body?: string;
      frontmatter?: Record<string, unknown>;
      noteType?: string;
      path?: string;
    };
    const body = String(input.body ?? proposal.body);
    // The reviewer's frontmatter, when a rail-bearing surface sent it; new
    // notes fall back to the proposal's own. Absent input leaves the note's
    // frontmatter alone.
    const reviewerFm =
      input.frontmatter ?? (proposal.target_note_id === null ? proposal.frontmatter : undefined);

    let noteId: string;
    if (proposal.target_note_id !== null) {
      const note = liveNote(proposal.target_note_id);
      writeBody(note, body);
      if (reviewerFm) {
        note.frontmatter = { ...note.frontmatter, ...reviewerFm };
        publish({ type: "note.updated", note_id: note.note_id, snapshot_id: note.snapshot_id });
      }
      noteId = note.note_id;
    } else {
      // A new note lands at the destination the agent proposed. Only when the
      // proposal named none does it fall back to a name derived from the
      // body's first heading — pathless accepted proposals cannot exist once
      // files are the truth. The real engine applies the same precedence
      // (proposed path first); a fake that always invented a path would keep
      // the component suite green while hiding a note filed in the wrong place.
      const heading = /^#\s+(.+)$/m.exec(body)?.[1];
      const slug = (heading ?? proposal.proposal_id)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      // Most specific first, matching the real accept: the reviewer's
      // retarget, then what the agent proposed.
      const proposedPath = input.path?.trim() || proposal.path?.trim();
      noteId = mintId("note");
      const now = nowIso();
      const note: FakeNote = {
        note_id: noteId,
        // The reviewer's type wins over the proposal's: a proposal can arrive
        // with a type no schema knows, and repairing it in the rail has to
        // reach the committed note. The real engine resolves it the same way.
        type: input.noteType?.trim() || proposal.type || "capture",
        path: proposedPath ? proposedPath : `notes/${slug}`,
        frontmatter: { ...(proposal.frontmatter ?? {}), ...(reviewerFm ?? {}) },
        structure: null,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        body,
        snapshot_id: `snap-${noteId}-1`,
        op_count: 0,
      };
      store.notes.set(noteId, note);
      publish({ type: "note.updated", note_id: noteId, snapshot_id: note.snapshot_id });
    }
    resolvedProposal(proposal, "accepted");
    return noteId;
  },

  reject_proposal(args: Args): void {
    const proposal = store.proposals.get(String(args.proposalId));
    if (!proposal) notFound("proposal not found");
    resolvedProposal(proposal, "rejected");
  },

  dismiss_proposal(args: Args): void {
    const proposal = store.proposals.get(String(args.proposalId));
    if (!proposal) notFound("proposal not found");
    resolvedProposal(proposal, "dismissed");
  },

  undo_proposal(args: Args): void {
    // The real undo reverses the accept's op against the note and returns the
    // proposal to the queue. The fake models the queue-visible half.
    const proposal = store.proposals.get(String(args.proposalId));
    if (!proposal) notFound("proposal not found");
    if (proposal.status === "pending") return; // idempotent, as the engine is
    proposal.status = "pending";
    proposal.resolved_at = null;
    publish({ type: "proposal.created", proposal: proposalWire(proposal) });
  },
};

/* ── drafts ───────────────────────────────────────────────────────────── */

const draftHandlers = {
  save_draft(args: Args): void {
    // Saving on a locked vault fails rather than degrading to an unsealed
    // write; the asymmetry with load is deliberate.
    if (!store.unlocked) locked();
    const draft = args.draft as { proposalId: string };
    store.drafts.set(draft.proposalId, args.draft as never);
  },
  load_draft(args: Args) {
    // "Cannot read it right now" must not look like "no draft" and prune the
    // user's work, so a locked vault answers null and keeps the record.
    if (!store.unlocked) return null;
    return store.drafts.get(String(args.proposalId)) ?? null;
  },
  delete_draft(args: Args): void {
    store.drafts.delete(String(args.proposalId));
  },
};

/* ── folders ──────────────────────────────────────────────────────────── */

const folderHandlers = {
  list_folders(args: Args) {
    const includeDeleted = args.includeDeleted === true;
    return [...store.folders.values()].filter((f) => includeDeleted || f.deleted_at === null);
  },
  create_folder(args: Args) {
    const folderPath = String(args.folderPath);
    const existing = store.folders.get(folderPath);
    if (existing && existing.deleted_at === null) {
      rejection("conflict", "folder already exists");
    }
    const folder = { folder_path: folderPath, deleted_at: null };
    store.folders.set(folderPath, folder);
    return folder;
  },
  delete_folder(args: Args): void {
    const folderPath = String(args.folderPath);
    // The engine upserts the marker: trashing an undeclared folder declares it
    // trashed. Never not_found.
    const folder = store.folders.get(folderPath) ?? { folder_path: folderPath, deleted_at: null };
    folder.deleted_at = nowIso();
    store.folders.set(folderPath, folder);
    // Soft-cascade: notes under the prefix go to the trash with the folder.
    for (const note of store.notes.values()) {
      if (note.path === folderPath || note.path?.startsWith(`${folderPath}/`)) {
        if (note.deleted_at === null) note.deleted_at = folder.deleted_at;
      }
    }
  },
  restore_folder(args: Args) {
    const folderPath = String(args.folderPath);
    // Restore requires a trashed marker — no marker, nothing to restore.
    const folder = store.folders.get(folderPath);
    if (!folder || folder.deleted_at === null) notFound("folder not found");
    folder.deleted_at = null;
    // Cascade: the notes under the prefix come back with the folder.
    for (const note of store.notes.values()) {
      if (note.path === folderPath || note.path?.startsWith(`${folderPath}/`)) {
        note.deleted_at = null;
      }
    }
    return folder;
  },
  purge_folder(args: Args): void {
    const folderPath = String(args.folderPath);
    // Only a trashed marker can be purged, and only the marker goes — the
    // notes inside stay in the trash, to be purged individually.
    const folder = store.folders.get(folderPath);
    if (folder && folder.deleted_at !== null) {
      store.folders.delete(folderPath);
    }
  },
  move_folder(args: Args) {
    const from = String(args.from);
    const to = String(args.to);
    if (to.startsWith(`${from}/`)) {
      rejection("invalid_input", "cannot move a folder into its own subtree");
    }
    // Occupied destination: a live marker or a live note already at it.
    const target = store.folders.get(to);
    if (target && target.deleted_at === null) {
      rejection("conflict", "a folder with that name already exists there");
    }
    const occupiedByNote = [...store.notes.values()].some(
      (n) => n.deleted_at === null && (n.path === to || n.path?.startsWith(`${to}/`)),
    );
    if (occupiedByNote) {
      rejection("conflict", "a folder with that name already exists there");
    }
    // The engine's move is atomic: every note under the prefix and every
    // marker under the prefix are rewritten together. The source marker need
    // not exist — notes can sit under a path prefix without a declared marker.
    const rewrite = (path: string | null): string | null => {
      if (path === from) return to;
      if (path?.startsWith(`${from}/`)) return to + path.slice(from.length);
      return path;
    };
    for (const note of store.notes.values()) note.path = rewrite(note.path);
    for (const [key, folder] of store.folders) {
      const next = rewrite(key);
      if (next !== key) {
        store.folders.delete(key);
        store.folders.set(next as string, { ...folder, folder_path: next as string });
      }
    }
    // Both kinds move: the notes under a moved folder move with it, so a file
    // rule left at the old path would stop describing its note.
    for (const [key, setting] of store.folderSettings) {
      const next = rewrite(key);
      if (next !== key) {
        store.folderSettings.delete(key);
        store.folderSettings.set(next as string, { ...setting, folder_path: next as string });
      }
    }
    return { folder_path: to, deleted_at: null };
  },
};

/* ── folder settings ──────────────────────────────────────────────────── */

/** `kind` is optional on the wire, defaulting to a folder rule, as in Rust. */
function ruleKindArg(args: Args): "folder" | "file" {
  return args.kind === "file" ? "file" : "folder";
}

/** The rules as the client resolver wants them. */
function currentRules() {
  return [...store.folderSettings.values()]
    .filter((s) => s.agent_readable !== null)
    .map((s) => ({
      folderPath: s.folder_path,
      agentReadable: s.agent_readable === true,
      kind: s.kind,
    }));
}

/**
 * Move or drop the rule for a note whose path changed.
 *
 * Mirrors the engine's cascade, including the conflict rule: a rule already at
 * the destination was written about that location deliberately and wins, and
 * the source row goes either way so no rule is left pointing at a vacated path.
 * Unfiling drops the rule outright -- an unfiled note has no key to hang one on.
 */
function moveFileRule(from: string | null, to: string | null): void {
  if (from === null || from === to) return;
  const rule = store.folderSettings.get(from);
  if (rule === undefined || rule.kind !== "file") return;
  store.folderSettings.delete(from);
  if (to !== null && !store.folderSettings.has(to)) {
    store.folderSettings.set(to, { ...rule, folder_path: to });
  }
}

const folderSettingHandlers = {
  list_folder_settings() {
    return [...store.folderSettings.values()];
  },
  upsert_folder_setting(args: Args) {
    const key = String(args.folderPath);
    const existing = store.folderSettings.get(key);
    const setting: FakeFolderSetting = {
      folder_path: key,
      auto_accept: args.autoAccept === true,
      agent_readable: existing?.agent_readable ?? null,
      // Like the engine: `kind` is set on insert and left alone on conflict, so
      // a trust write can never widen a file rule into a folder one.
      kind: existing?.kind ?? ruleKindArg(args),
    };
    store.folderSettings.set(key, setting);
    return setting;
  },
  set_folder_agent_readable(args: Args) {
    const key = String(args.folderPath);
    const existing = store.folderSettings.get(key);
    const agentReadable = (args.agentReadable ?? null) as boolean | null;
    store.folderSettings.set(key, {
      folder_path: key,
      auto_accept: existing?.auto_accept ?? false,
      agent_readable: agentReadable,
      kind: existing?.kind ?? ruleKindArg(args),
    });
    // Mirror the engine: what agents cannot see cannot stay trusted.
    const rules = currentRules();
    for (const [path, s] of store.folderSettings) {
      if (!s.auto_accept) continue;
      if (!isAgentReadable(path, rules)) {
        store.folderSettings.set(path, { ...s, auto_accept: false });
      }
    }
    return (
      store.folderSettings.get(key) ?? {
        folder_path: key,
        auto_accept: false,
        agent_readable: agentReadable,
        kind: ruleKindArg(args),
      }
    );
  },
  delete_folder_setting(args: Args): void {
    store.folderSettings.delete(String(args.folderPath));
  },
};

/* ── pairings ─────────────────────────────────────────────────────────── */

/** The engine's bearer shape: `<pairing_id>.<base32 secret>`. */
function fakeBearer(pairingId: string): string {
  return `${pairingId}.${store.nextId.toString(32).toUpperCase()}${store.nextId.toString(32).toUpperCase()}`;
}

function pairingWire(pairing: {
  pairing_id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  expires_at: string | null;
  rate_limit_per_minute: number;
  auto_accept_hourly_cap: number;
}) {
  return { ...pairing };
}

const pairingHandlers = {
  list_pairings() {
    return [...store.pairings.values()].map(pairingWire);
  },
  create_pairing(args: Args) {
    requireUnlocked();
    const ttlDays = args.ttlDays == null ? null : Number(args.ttlDays);
    const pairing = {
      pairing_id: mintId("pair"),
      label: String(args.label ?? ""),
      created_at: nowIso(),
      last_used_at: null,
      revoked_at: null,
      expires_at:
        ttlDays === null ? null : new Date(Date.now() + ttlDays * 86_400_000).toISOString(),
      rate_limit_per_minute: 60,
      auto_accept_hourly_cap: 240,
    };
    store.pairings.set(pairing.pairing_id, pairing);
    return { pairing: pairingWire(pairing), bearer_token: fakeBearer(pairing.pairing_id) };
  },
  remint_pairing(args: Args) {
    const pairing = store.pairings.get(String(args.pairingId));
    // The engine refuses a revoked pairing outright — re-minting must not
    // quietly un-revoke access that was taken away.
    if (!pairing || pairing.revoked_at !== null) notFound("pairing not found");
    const ttlDays = args.ttlDays == null ? null : Number(args.ttlDays);
    pairing.expires_at =
      ttlDays === null ? null : new Date(Date.now() + ttlDays * 86_400_000).toISOString();
    return { pairing: pairingWire(pairing), bearer_token: fakeBearer(pairing.pairing_id) };
  },
  revoke_pairing(args: Args): void {
    const pairing = store.pairings.get(String(args.pairingId));
    if (!pairing) notFound("pairing not found");
    pairing.revoked_at = nowIso();
  },
};

/* ── account ──────────────────────────────────────────────────────────── */

const accountHandlers = {
  get_account() {
    if (!store.account) notFound("no account");
    return { ...store.account };
  },
};

/** The folders the relay would send, as the sharing rules resolve them. */
function sharedFolders(): string[] {
  return [...store.folderSettings.values()]
    .filter((f) => f.agent_readable === true)
    .map((f) => f.folder_path)
    .sort();
}

const relayHandlers = {
  relay_status() {
    return {
      enabled: store.relay !== null,
      url: store.relay?.url ?? null,
      pairing_id: store.relay?.pairing_id ?? null,
      provisioned_at: store.relay?.provisioned_at ?? null,
      last_push_at: store.relay?.last_push_at ?? null,
      last_pull_at: store.relay?.last_pull_at ?? null,
      bearer: store.relay?.bearer ?? null,
      shared_folders: sharedFolders(),
    };
  },
  relay_provision(args: Args) {
    requireUnlocked();
    const url = String(args.url ?? "").trim();
    const credential = String(args.credential ?? "");
    if (!url) notFound("a relay URL is required");
    if (!credential.includes(".") || credential.split(".")[0] !== store.account_id) {
      rejection("invalid_input", "this provision credential belongs to a different vault");
    }
    const pairing_id = mintId("pair");
    store.pairings.set(pairing_id, {
      pairing_id,
      label: "remstow desktop (relay)",
      created_at: nowIso(),
      last_used_at: null,
      revoked_at: null,
      expires_at: null,
      rate_limit_per_minute: 60,
      auto_accept_hourly_cap: 240,
    });
    store.relay = {
      url,
      pairing_id,
      bearer: fakeBearer(pairing_id),
      provisioned_at: nowIso(),
      last_push_at: null,
      last_pull_at: null,
    };
    return {
      enabled: true,
      url,
      pairing_id,
      provisioned_at: store.relay.provisioned_at,
      last_push_at: null,
      last_pull_at: null,
      bearer: store.relay.bearer,
      shared_folders: sharedFolders(),
    };
  },
  relay_push() {
    requireUnlocked();
    if (!store.relay) rejection("invalid_input", "the relay is not enabled");
    store.relay.last_push_at = nowIso();
    const shared = [...store.notes.values()].filter((n) =>
      [...store.folderSettings.values()].some(
        (f) => f.agent_readable === true && n.path !== null && n.path.startsWith(f.folder_path),
      ),
    );
    return { outcome: "applied", as_of: nowIso(), pushed: shared.length, withheld: 0 };
  },
  /** Records the request instead of spawning a file manager. */
  reveal_in_file_manager(args: Args) {
    requireUnlocked();
    store.revealed.push({
      path: (args.path as string | null) ?? null,
      isFolder: Boolean(args.isFolder),
    });
    return null;
  },
  relay_pull() {
    requireUnlocked();
    if (!store.relay) rejection("invalid_input", "the relay is not enabled");
    store.relay.last_pull_at = nowIso();
    return { received: 0, ingested: 0, duplicates: 0, acknowledged: 0 };
  },
  relay_disable() {
    const reached = store.relay !== null;
    store.relay = null;
    return { relay_reached: reached };
  },
};

/* ── the dispatch table ───────────────────────────────────────────────── */

type Handler = (args: Args) => unknown;

const HANDLERS: Record<string, Handler> = {
  ...identityHandlers,
  ...vaultLocationHandlers,
  ...noteHandlers,
  ...proposalHandlers,
  ...draftHandlers,
  ...folderHandlers,
  ...folderSettingHandlers,
  ...pairingHandlers,
  ...relayHandlers,
  ...accountHandlers,
};

/** Invoke a command against the store. Rejects in the command layer's shape. */
export async function dispatch(command: string, args?: Args): Promise<unknown> {
  const handler = HANDLERS[command];
  if (!handler) {
    rejection(
      "internal",
      `fake engine: no handler for ${command} — if the app reaches this command, the fake must model it`,
    );
  }
  return handler(args ?? {});
}
