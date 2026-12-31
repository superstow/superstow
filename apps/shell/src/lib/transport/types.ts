/**
 * The transport seam. The frontend calls these gateways with PLAINTEXT domain
 * operations; the `Transport` implementation decides how the bytes travel.
 * There is one implementation: `HttpTransport`, which seals in the browser and
 * sends only ciphertext to the server.
 *
 * Every interface here is declared explicitly, in this file. They used to be
 * indexed off the hosted API client's method types (`ApiClient["folders"]`),
 * which coupled the seam to the retired HTTP client two ways: the client
 * could never leave the tree, and a signature change there silently moved
 * every call site here. That coupling ended when the browser client was cut.
 */

import type {
  Access,
  Account,
  AgentProvenance,
  AuthLoginParamsResponse,
  AuthLoginRequest,
  AuthLoginResponse,
  AuthSignupRequest,
  AuthSignupResponse,
  BillingSummary,
  Bridge,
  BridgeRequest,
  Folder,
  FolderSetting,
  Frontmatter,
  KdfParams,
  NoteMetadata,
  Proposal,
  PushStatus,
  PushSubscriptionRequest,
  RootProposals,
  RuleKind,
  Session,
} from "@/lib/api/types";
import type { LockReason } from "@/lib/auth/lock-reason";
import type { TabLockShown } from "@/lib/auth/tab-lock";
import type { StampPreview } from "@/lib/folders/default-stamp";
import type { FolderRestoreScope, MoveEffect, SamePathNarrowing } from "@/lib/folders/plan";
import type { ResumeDecision } from "@/lib/idle-lock";
import type { DecryptedProposal } from "@/lib/proposals/proposal-data";
import type { EnvelopeErrorCode } from "./errors";

/**
 * What a restore brought back. Where a folder and a note of one name meet on
 * it at different levels, both end up at the stricter one under one rule,
 * and `narrowed` says which of them gave way, so the screen can say so.
 */
export type Restored<T> = T & { readonly narrowed?: ReadonlyArray<SamePathNarrowing> };

/** Whether the links to what a write moved or renamed followed it. `linksLeft`:
 *  a link may still be the old one, since its note could not be opened or changed, or
 *  the new one would show agents where a private note is. */
export type LinksFollowed = { readonly linksLeft?: true };

/**
 * What `unlock` accepts: a passphrase, plus, on the web, the account id and
 * its KDF parameters (from the server's login params). The web opens the
 * account's key wrap in the browser: the id binds the wrap's AD, and the
 * parameters are what a first wrap is made under when an unfinished signup
 * has none. There is deliberately no raw-key variant to tempt key bytes
 * through a component.
 */
export type UnlockSecret = {
  readonly passphrase: string;
  readonly accountId: string;
  readonly kdfParams: KdfParams;
};

/** What changing the passphrase needs: the current one, to prove it, and the
 *  new one. Key handling stays inside the transport. */
export type ChangePassphraseInput = {
  readonly current: string;
  readonly next: string;
};

/** A note body plus the snapshot coordinates a caller needs to write the next
 *  revision or diff against it. */
export interface DecryptedSnapshot {
  readonly noteId: string;
  readonly snapshotId: string;
  readonly opCount: number;
  /** Plaintext markdown/JSON. */
  readonly body: string;
}

export interface CreateNoteInput {
  /** Plaintext body, or `null` for a keyless empty placeholder. */
  readonly body: string | null;
  /*
   * No client-supplied id. The store mints it. An optional one existed for
   * exactly one caller — the markdown import — and one transport honoured it
   * while the other silently dropped it, so callers holding one addressed a
   * note that existed on one side and not the other. Deleted, not fixed.
   */
  /** Frontmatter to start the note with, kept verbatim. */
  readonly frontmatter?: Frontmatter;
  readonly path?: string;
  /** An import is writing it: sealed with its metadata, shown as its origin. */
  readonly imported?: true;
  /**
   * Ties the tries of one create together, for a caller that tries again after
   * a network error. The store still mints the id: on the first try it puts it
   * here, and a later try with the same attempt goes out under that id. The
   * server refuses a second create under an id it holds, so a refusal for it
   * means an earlier try landed with no answer, and that note is returned
   * rather than a second one made.
   */
  readonly attempt?: CreateAttempt;
  /** Gives the create up: the request is aborted. Abandoned, it may still land. */
  readonly signal?: AbortSignal;
  /** See `StampDefault`. */
  readonly stampDefault?: true;
  /**
   * With `stampDefault` and no `path`: the name the note takes at the top level
   * while the default level would share it, numbered when a live note or folder
   * has it. A note with no folder is always private, so left unfiled the default
   * could never reach it. Otherwise it stays unfiled.
   */
  readonly topLevelName?: string;
  /** The note this is a copy of: the copy is never more open than it, from the
   *  first write on. Where the folder is, the copy gets a rule of its own. */
  readonly copyOf?: string;
}

/** One create's tries: see `CreateNoteInput.attempt`. Written by the store. */
export type CreateAttempt = { noteId?: string };

export interface PatchBodyInput {
  /** Plaintext. */
  readonly body: string;
  readonly previousSnapshotId: string;
  readonly opCount: number;
  /** The head this text was typed on, when that is not `previousSnapshotId`: an
   *  unsaved edit put back. Text typed on a head read under the content key is
   *  not sealed under a shared key. */
  readonly typedOn?: string;
  /** Some of that text was typed while this device had the note as private. It is
   *  not sealed under a shared key either, whichever head it was typed on. */
  readonly typedPrivate?: boolean;
  /** The person asked for this save: by typing, Mod-S, Try again or Keep mine. Text
   *  typed while the note was private may then go where the person's own rules share
   *  the place this device last wrote it at, unless the share was made on this page,
   *  which asks first. Never for text put back, nor from a closed editor. */
  readonly asked?: boolean;
  /** The key an earlier version's text was sealed under, when the text is that
   *  version put back. Text only ever sealed under the content key is not
   *  sealed under a shared key either. */
  readonly restoredFrom?: number;
}

/** One version of a note in its history. Re-seals of one text are one version. */
export interface NoteVersion {
  /** The snapshot it opens from. */
  readonly snapshotId: string;
  /** Which text it is: every re-seal of it shares this id. */
  readonly bodyId: string;
  /** When the text was stored, as the server stamps times. */
  readonly createdAt: string;
  /** The text the note holds now. */
  readonly current: boolean;
  /** The agent whose accepted edit wrote it, when one did. */
  readonly author?: AgentProvenance;
}

/** One page of a note's history, newest first. */
export interface NoteHistoryPage {
  readonly versions: ReadonlyArray<NoteVersion>;
  /** Where the next page starts, or null on the last. */
  readonly next: string | null;
  /** Saves less than this many milliseconds apart are one editing session. */
  readonly sessionGapMs: number;
  /** The plan whose rule keeps these versions, and how many days back it
   *  reaches; null where nothing is removed. */
  readonly kept: { readonly by: "free" | "paid"; readonly days: number } | null;
}

/** What putting an earlier version back needs: the version, and the head it
 *  goes on top of, as a save names it. */
export interface RestoreVersionInput {
  readonly snapshotId: string;
  readonly previousSnapshotId: string;
  readonly opCount: number;
}

/** Result of reading a proposal body: the plaintext, or the failure code so
 *  the review UI can show an unreadable state. */
export type ProposalBodyResult =
  | { readonly body: string }
  | { readonly decryptError: EnvelopeErrorCode };

/** What a search found. `complete` is false when some bodies could not be read
 *  (the server failed or took too long), so those notes matched on their names
 *  only; the next search asks for them again. */
export type SearchResult = {
  readonly notes: ReadonlyArray<NoteMetadata>;
  readonly complete: boolean;
};

/** The text of the live notes this session could read, by note id. */
export type NoteTexts = {
  readonly bodies: ReadonlyMap<string, string>;
  /** False when some could not be fetched: links in them are missing. */
  readonly complete: boolean;
};

export interface NotesGateway {
  list(opts?: { include_deleted?: boolean }): Promise<ReadonlyArray<NoteMetadata>>;
  search(query: string, limit?: number): Promise<SearchResult>;
  /** Change a note's metadata. A path change also rewrites, in the same
   *  write, the links it would otherwise break, in frontmatter and in notes'
   *  text: all of it lands or none (see `textRewrites`). A link that
   *  cannot be rewritten is left, and `linksLeft` says so. A path
   *  another live note has, compared ignoring case, is refused (409). */
  updateMetadata(
    noteId: string,
    patch: Record<string, unknown>,
  ): Promise<NoteMetadata & LinksFollowed>;
  /**
   * Turn every frontmatter value that is a live note's id into a link to it
   * by name: the move from links by id. Idempotent, and planned against the
   * notes as they are, so two tabs running it write once. Resolves to whether
   * anything was written.
   */
  migrateIdLinks(): Promise<boolean>;
  /**
   * Live notes that share a path, compared ignoring case, as two tabs or
   * devices saving at once can leave them: the oldest keeps it and each later
   * one takes the next free name. Planned against the notes as they are, so
   * two tabs running it write once. Resolves to whether anything was written.
   */
  repairDuplicatePaths(): Promise<boolean>;
  /** Bring a note back from the trash, at its path, or with `unfile` at its
   *  name at the top level. A path another live note took meanwhile, compared
   *  ignoring case, gives the next free name: the result says where it went. */
  restore(noteId: string, opts?: { readonly unfile?: boolean }): Promise<Restored<NoteMetadata>>;
  delete(noteId: string): Promise<void>;
  /** Keep a note a bridge filed outside a trusted folder where it is, at the
   *  level its folder gives it, and stop flagging it. */
  keep(noteId: string): Promise<void>;
  purge(noteId: string): Promise<void>;

  /** The note's current body. Served from this session's memory when the
   *  note has not changed since it was last read; `fresh` always asks the
   *  server (after an accept or undo the server changed it, not this tab). */
  /** `opened`: the person is opening it to read and edit, which is what lets a note
   *  this device last saw as private be saved on the key its head is under. */
  readBody(
    noteId: string,
    opts?: {
      readonly fresh?: boolean;
      readonly opened?: boolean;
      /** Read for Keep mine, the person's text going over it. Counts as `opened`
       *  only where their own rules share where this device last wrote it. */
      readonly overwriting?: boolean;
    },
  ): Promise<DecryptedSnapshot>;
  /** Start fetching what a search reads, without waiting for it: called when
   *  search opens, so the first query does not pay for it. */
  prepareSearch(): void;
  /**
   * The text of these notes (the live ones the caller lists), for the links
   * written in them: the bodies search reads, fetched once and kept in memory
   * for the session, never stored. Only what changed since is fetched again,
   * and the notes are not listed again for it.
   */
  textsForLinks(noteIds: ReadonlyArray<string>): Promise<NoteTexts>;
  /**
   * The text of these notes as it is now, for an export: the notes are listed
   * again first, then every body not already read at its current head is
   * fetched, a hundred to a request. A note that is a placeholder or will not
   * open is left out of `bodies`.
   */
  readBodies(noteIds: ReadonlyArray<string>): Promise<NoteTexts>;
  createNote(input: CreateNoteInput): Promise<NoteMetadata>;
  /** Whether the note is private as far as this device knows now, which is what
   *  text typed into it now is. At once, for each keystroke. */
  isPrivateHere(noteId: string): boolean;
  /** The head this page itself wrote by re-sealing `snapshotId` (sharing the note
   *  or taking it back moves its text to another key), or null. Same text, so an
   *  editor with nothing unsaved on `snapshotId` may build on it. Never a head the
   *  server only lists. */
  resealedHere(noteId: string, snapshotId: string): string | null;
  /** Write `body` as the new head. Refuses, as a conflict, a base that is no
   *  longer the head. */
  patchBody(noteId: string, input: PatchBodyInput): Promise<DecryptedSnapshot>;
  /** One page of the note's versions, newest first: what the server keeps for
   *  the account's plan. Ids and times only; `readVersion` opens one. */
  history(noteId: string, opts?: { readonly before?: string }): Promise<NoteHistoryPage>;
  /** An earlier version's text, opened in the browser with the key it was
   *  sealed under. Throws `EnvelopeError` when it will not open. */
  readVersion(noteId: string, snapshotId: string): Promise<string>;
  /** Write an earlier version's text as the note's new head: a save like any
   *  other, through the same checks, so nothing is removed and the version
   *  restored over stays in the history. */
  restoreVersion(noteId: string, input: RestoreVersionInput): Promise<DecryptedSnapshot>;
}

/** A note an earlier try at accepting a proposal made, still in the notes after
 *  the proposal was discarded: it may hold the person's work, or this page cannot
 *  tell, so it stays and the person is told where it is. */
export interface LeftNote {
  readonly noteId: string;
  readonly path: string | null;
}

/** What the person has to know after an undo, of the note it was about: one an accept
 *  made, `kept` because it changed since; or one moved back, `still-private` though
 *  agents could read it there before, because the accept had made it private. */
export interface AfterUndo extends LeftNote {
  readonly kind: "kept" | "still-private";
}

/** A new note an agent proposed into a private folder, which this browser
 *  declined unseen: the agent is never told the folder is there. */
export interface DeclinedProposal {
  readonly proposalId: string;
  /** Where the agent asked to put it. */
  readonly path: string;
  /** The bridge that proposed it. */
  readonly bridgeId: string;
}

/** What accepting an agent's move would do, worked out on the notes and rules
 *  as this page has them, for the person to judge before they accept. */
export interface MoveReview {
  /** Where the note is now, which may not be where the agent read it. */
  readonly from: string | null;
  /** Where it would go: the agent's path, or the one the person gave. */
  readonly to: string;
  /** Why it cannot be accepted like this, in the person's words, or null. */
  readonly refused: string | null;
  /** What the move does to the note's level, as the explorer says it of a move. */
  readonly effect: MoveEffect | null;
  /** The note's level before and after. */
  readonly before: Access;
  readonly after: Access;
  /** Links in other notes that would be rewritten to follow it. */
  readonly links: number;
  /** False when some links would not follow it, or may not: see `LinksFollowed`. */
  readonly linksComplete: boolean;
  /** Whether a note agents read would then link to it by a new name, where they cannot
   *  read the note itself. */
  readonly namedToAgents: boolean;
}

export interface ProposalsGateway {
  list(status: "pending" | "resolved"): Promise<ReadonlyArray<Proposal>>;
  reject(proposalId: string, body: { reason?: string }): Promise<Proposal>;
  /** Discard it. Returns a note an earlier try at accepting it left, if any. */
  dismiss(proposalId: string): Promise<LeftNote | null>;
  /** Take back an accepted or discarded proposal. An edit's frontmatter
   *  changes go back too, each key only while it still holds the agent's
   *  value. A new note's accept made a note: it goes too, unless it changed
   *  since the accept, and then it is returned, so the person is told it is
   *  still there. A moved note goes back, but is not opened to agents again: that
   *  is returned too. `onLinksLeft`: as for `accept`. A refusal is said in words for
   *  the person. */
  undo(proposalId: string, onLinksLeft?: () => void): Promise<AfterUndo | null>;
  /** Why `proposal` could not be undone once settled, or null when it could:
   *  one sealed under a shared key that has moved on since (a bridge was
   *  disconnected or re-secured) is refused by the server. */
  cannotUndo(proposal: Proposal): string | null;
  /** Hear of the proposals this page declines as it lists them (see
   *  `DeclinedProposal`), so the person is told. Returns the unsubscribe. */
  onDeclined(listener: (declined: ReadonlyArray<DeclinedProposal>) => void): () => void;
  /** What accepting a move (`proposal.move`) would do, to `to` or, omitted, to
   *  where the agent asked. */
  reviewMove(proposal: Proposal, to?: string): Promise<MoveReview>;

  /** Read one proposal's body, opened in the browser. */
  readBody(proposal: Proposal): Promise<ProposalBodyResult>;
  /** Accept a proposal, committing the reviewer's final body. Returns the
   *  affected note id.
   *
   *  `opts.frontmatter` is the reviewer's final frontmatter, sent only from a
   *  surface that showed the rail: the accept writes it onto the note (new
   *  notes) or merges it over the file's (edits). Accepting from the queue
   *  omits it, so an agent's stale copy never regresses frontmatter the
   *  reviewer was not shown.
   *
   *  `opts.path` carries a retarget: the agent proposed a folder and the
   *  reviewer moved it before accepting. Omitted, the proposal's own path
   *  stands. Ignored for an edit. For a move it is where the note goes instead:
   *  anywhere, a private folder included.
   *
   *  `opts.body` is the text the reviewer accepted, sent from the review
   *  editor. Omitted (an accept from the queue or the note), the proposal's
   *  own body is committed.
   *
   *  `opts.base` is the head of the target note the review editor showed the
   *  proposal against, sent with `opts.body`: the accept is refused if the
   *  note's text moved past it, instead of past what the agent read. That is
   *  how text merged by hand after the note changed can land. An edit only.
   *
   *  An edit's own frontmatter changes (`proposal.frontmatter_changes`) land
   *  with it, key by key on the note as it is then: a key the person changed
   *  after the agent read the note keeps the person's value. An edit with
   *  none writes no frontmatter.
   *
   *  `opts.onLinksLeft` is called when a move landed and some link did not follow it
   *  (see `LinksFollowed`). */
  accept(
    item: DecryptedProposal,
    opts?: {
      frontmatter?: Record<string, unknown>;
      path?: string;
      body?: string;
      base?: string;
      onLinksLeft?: () => void;
    },
  ): Promise<string>;
}

/**
 * Bridges: programs the user runs that serve their shared notes to agents.
 * The web app's agent path. Approving one seals the shared key to it in this
 * tab; revoking one rotates the key so it opens nothing written after.
 */
export interface BridgesGateway {
  list(): Promise<ReadonlyArray<Bridge>>;
  /**
   * The pending bridge showing `code`, or null. The code is checked against
   * the bridge's public key here, so a server that substituted its own key is
   * caught rather than trusted. A code carrying more than the fingerprint finds
   * nothing and sends nothing: only the fingerprint is ever looked up.
   */
  find(code: string): Promise<BridgeRequest | null>;
  /** Approve it, with the approval secret the bridge gave this browser. The secret
   *  goes in the sealed pin and tags each wrap, and is not sent. `label` is the name
   *  the person gave it; without one it keeps the label it asked with. */
  approve(request: BridgeRequest, approvalSecret: string, label?: string): Promise<Bridge>;
  /** Rename a connected bridge. The name is plain text the server keeps; nothing
   *  sealed changes. */
  rename(bridgeId: string, label: string): Promise<Bridge>;
  /** Refuse it here: takes back any pin an unanswered approve left on. The deny
   *  itself is not sent. Anyone who has seen a bridge's code can find its request,
   *  so a deny the server honoured would let them turn the bridge away; it expires
   *  instead. After an unanswered approve the list is read, and a bridge that try
   *  connected is disconnected: `"disconnected"`. */
  deny(requestId: string): Promise<"denied" | "disconnected">;
  revoke(bridgeId: string): Promise<void>;
  /** The bridges connected, for the person to say which stay after Re-secure sharing.
   *  `pinned`: this device approved it, so it can stay, and the fingerprint is the
   *  one on its own list. */
  resecureChoices(): Promise<ReadonlyArray<ResecureChoice>>;
  /**
   * Re-secure sharing: disconnect every bridge not in `keep`, move the shared key past
   * anything this device or the server has seen, and write the pins and the rules
   * back from this device's record. For a person who suspects the server.
   */
  resecure(keep: ReadonlyArray<string>): Promise<void>;
  /** Why nothing new can be shared from this page, if so. */
  sharingBlocked(): Promise<SharingBlocked>;
  /** Whether a bridge the person disconnected still holds the shared key: until the
   *  key moves, the server refuses what agents write to shared notes. Two small
   *  reads, and it waits for no other write. */
  keyChangeOwed(): Promise<boolean>;
  /** Move the shared key if that is owed, wrapped for the bridges still connected and
   *  approved. Refused where the person has something to settle first. A refusal
   *  that names a `check` in its details lands once they accept that one. */
  finishKeyChange(opts?: { readonly accepts?: ReadonlyArray<KeyChangeCheck> }): Promise<void>;
}

/** What only the person can say of a key change left owed: that the bridges listed
 *  are theirs, in a browser where they have not said so, or that a note an agent
 *  filed under an older key may move with the rest and lose its warning. */
export type KeyChangeCheck = "new_device" | "filed_behind";

/** Why nothing new can be shared from a page: the server is behind it, it cannot keep
 *  its device record, or a write of that record hung and may land yet. */
export type SharingBlocked = "older_key" | "no_record" | "record_waiting" | null;

export interface ResecureChoice {
  readonly bridge_id: string;
  readonly label: string;
  readonly fingerprint: string;
  readonly pinned: boolean;
}

/** A draft of a proposal under review: the user's in-progress edits, held
 *  client-side until Accept promotes them or Discard throws them away. */
export interface Draft {
  readonly proposalId: string;
  /** Markdown body as edited by the user. */
  readonly body: string;
  /** Frontmatter as the reviewer left it in the rail. */
  readonly frontmatter: Record<string, unknown>;
  /** Destination path (new-note proposals); null = unfiled / inherit. */
  readonly path: string | null;
  /** An edit's: the version of the note this text was merged onto, so a note
   *  that changed since is merged again from here. Absent on a draft of the
   *  agent's text, which was written against the version the agent read. */
  readonly base?: string;
  /** Epoch ms of the last edit. Diagnostics + last-write ordering only. */
  readonly updatedAt: number;
}

/**
 * Review drafts. Not vault content — no note, no op, no history — but
 * sensitive, so they are sealed in the browser before they touch storage.
 */
export interface DraftsGateway {
  /**
   * Persist a draft. Throws `TransportLockedError` when locked — saving
   * unsealed would break the posture, so it fails rather than degrading.
   *
   * ORDERING CONTRACT: the caller must serialise saves per proposal (await the
   * previous `save` before scheduling the next). The debounced
   * single-writer-per-proposal editor satisfies this.
   */
  save(draft: Draft): Promise<void>;
  /** Load a draft. `null` when absent, or when locked — "cannot read it right
   *  now" must not be mistaken for "this record is bad" and prune the user's
   *  work, so the record is left intact for the next unlock. */
  load(proposalId: string): Promise<Draft | null>;
  delete(proposalId: string): Promise<void>;
}

/** Text typed in a note that its save has not taken, as one editor left it. */
export interface NoteDraft {
  readonly noteId: string;
  /** The editor that keeps it. Each has its own, so one never replaces another's. */
  readonly id: string;
  /** The note's whole markdown as typed. */
  readonly body: string;
  /** The snapshot it was typed over. */
  readonly baseSnapshotId: string;
  /** Some of it was typed while the note was private (`isPrivateHere`). */
  readonly typedPrivate: boolean;
  /** Epoch ms when it was kept. */
  readonly updatedAt: number;
}

/**
 * Unsaved text of notes, sealed in the browser before it touches storage, beside
 * the review drafts. Never sent to the server.
 *
 * Calls for one draft are carried out in the order they were made, so a delete
 * is never undone by a save asked for before it.
 */
export interface NoteDraftsGateway {
  /** Keep a draft. Sealed at once, before anything is awaited, so one asked for
   *  just before a lock is still kept. Throws `TransportLockedError` when locked.
   *  Resolves to whether the device record has the note as private, which another
   *  tab may know and this page not yet. Only looked at: nothing of it is taken
   *  into this page, so it can never make the page's own answer less private. */
  save(draft: NoteDraft): Promise<boolean>;
  /** The note's drafts, newest first. Empty when locked, which leaves them. */
  list(noteId: string): Promise<ReadonlyArray<NoteDraft>>;
  delete(noteId: string, id: string): Promise<void>;
}

/**
 * Seals preferences for this browser's own storage under the content key, without
 * the key leaving `lib/transport`. Synchronous, because the preferences are read
 * during render.
 */
export interface LocalSealer {
  /** The sealed text, or `null` while locked: nothing can be sealed then. */
  seal(plaintext: string): string | null;
  /** The plain text, or `null` while locked or when this key cannot open it. */
  open(sealed: string): string | null;
  /** Where the open account's entries sit in this browser's storage, a value
   *  that does not name the account; `null` while locked. */
  slot(): string | null;
}

/** Folder markers: the tree, plus the trash lifecycle. */
export interface FolderDirsGateway {
  list(opts?: { include_deleted?: boolean }): Promise<ReadonlyArray<Folder>>;
  /** `copyOf`: the folder this will be a copy of. It and the folders in it are
   *  given no wider level than theirs, in the same write. */
  create(folderPath: string, opts?: StampDefault & { readonly copyOf?: string }): Promise<Folder>;
  delete(folderPath: string): Promise<void>;
  /** Bring a trashed folder back with everything trashed under it, or with
   *  `only` what one trash took (its Undo). */
  restore(folderPath: string, only?: FolderRestoreScope): Promise<Restored<Folder>>;
  /** The atomic cascading move; an occupied destination is a conflict. */
  move(from: string, to: string): Promise<Folder & LinksFollowed>;
  /** File every live note with no folder into this folder, in one change. */
  fileUnfiled(folderPath: string): Promise<Folder & LinksFollowed>;
  /** Delete a trashed folder for good, with the trashed markers beneath it and
   *  the trashed notes at or under it, in one change. `notes` limits the notes
   *  to the ones the person was told would go; one no longer in the trash stays. */
  purge(folderPath: string, opts?: { readonly notes?: ReadonlyArray<string> }): Promise<void>;
}

/**
 * Sharing and trust rules, on folders and on single notes.
 *
 * `key` is a folder path or a note path, and `kind` says which. It defaults to
 * `"folder"` so that every existing call site keeps meaning what it meant.
 */
export interface FolderSettingsGateway {
  list(): Promise<ReadonlyArray<FolderSetting>>;
  /** Told after every write from this tab that may have changed the rules or the
   *  settings beside them, whatever it was for (a trash, a rename, a new note at
   *  the default level), even one whose answer was lost: read them again. The
   *  server announces a change only to other tabs. Returns the unsubscribe. */
  onWritten(listener: () => void): () => void;
  /** Set the level on a folder or a note, or clear it with `null` so it
   *  inherits again. Answers with the rule as it now stands, or `null`. */
  set(key: string, access: Access | null, kind?: RuleKind): Promise<FolderSetting | null>;
  /** Whether an agent may propose a new note where no rule covers its path. */
  rootProposals(): Promise<RootProposals>;
  setRootProposals(value: RootProposals): Promise<void>;
  /** The level a note or folder made where no rule covers it is given. */
  defaultAccess(): Promise<Access>;
  setDefaultAccess(value: Access): Promise<void>;
  /** What the default would share of new notes at these paths, made in order:
   *  the level it would give them (private while there is no paid time, or
   *  while the plan cannot be read), and how many notes and folders. */
  previewDefaultLevel(paths: ReadonlyArray<string>): Promise<DefaultLevelPreview>;
}

/** What an import would share with agents: by the default level (`notes`,
 *  `folders`), and by rules already on where its notes go (`underRules`). */
export type DefaultLevelPreview = StampPreview & {
  readonly level: Access;
};

/**
 * Ask for the default level for new notes. Given on what the person makes (a
 * note, a folder, an import), never on a copy or a folder made to move into:
 * those hold what is already there. Where a rule covers the place, the default
 * is private, or there is no paid time, nothing is stamped.
 */
export type StampDefault = { readonly stampDefault?: true };

export interface FoldersGateway {
  readonly dirs: FolderDirsGateway;
  readonly settings: FolderSettingsGateway;
}

/** Server sessions: where this account is signed in. */
export interface SessionsGateway {
  list(): Promise<ReadonlyArray<Session>>;
  revoke(sessionId: string): Promise<void>;
}

export interface AccountGateway {
  /** `as`: the session to ask as, null for the cookie's. Default: the tab's. */
  get(as?: { readonly bearer: string | null }): Promise<Account>;
}

/** The server this app is talking to. */
export interface ServerGateway {
  /** The git commit it was built from; null when the build did not say. */
  commit(): Promise<string | null>;
}

/** The plan and paying for time. */
export interface BillingGateway {
  summary(): Promise<BillingSummary>;
  /** Start paying for `months`; answers with the checkout page to open. */
  checkout(months: number): Promise<string>;
}

/** Web Push for this device's session: whether the server can send, and
 *  this device's subscription and switches. */
export interface PushGateway {
  status(): Promise<PushStatus>;
  save(body: PushSubscriptionRequest): Promise<PushStatus>;
  /** `as`: the session to name, for a sign-out that has already dropped the
   *  tab's own state. Default: the tab's session. */
  remove(as?: { readonly bearer: string | null }): Promise<void>;
  /** Ask the server to send this device the test notification. */
  test(): Promise<void>;
}

/** Account sign-up and sign-in. */
export interface AuthGateway {
  signup(body: AuthSignupRequest): Promise<AuthSignupResponse>;
  loginParams(accountId: string): Promise<AuthLoginParamsResponse>;
  login(body: AuthLoginRequest): Promise<AuthLoginResponse>;
  /** End the session `bearer` names (the one this tab held, taken before its
   *  state was dropped) and the one the session cookie carries, and clear the
   *  cookie. Gives up after a deadline. */
  signOut(bearer: string | null): Promise<void>;
}

export interface Transport {
  readonly notes: NotesGateway;
  readonly proposals: ProposalsGateway;
  readonly drafts: DraftsGateway;
  readonly noteDrafts: NoteDraftsGateway;
  readonly localPrefs: LocalSealer;
  readonly folders: FoldersGateway;
  readonly sessions: SessionsGateway;
  readonly bridges: BridgesGateway;
  readonly billing: BillingGateway;
  readonly push: PushGateway;
  readonly account: AccountGateway;
  readonly server: ServerGateway;
  readonly auth: AuthGateway;

  /** Unlock the vault: derive the key from the passphrase and open the
   *  account's key wrap. */
  unlock(secret: UnlockSecret): Promise<void>;
  /**
   * Change the passphrase while unlocked. Re-wraps the same content key, so
   * no note is re-encrypted, and signs out every other session. Resolves to
   * how many sessions were signed out.
   */
  changePassphrase(input: ChangePassphraseInput): Promise<{ readonly revokedSessions: number }>;
  /**
   * Erase the account and everything in it, proving the passphrase.
   * The transport derives the proof itself, so the passphrase goes no further.
   */
  deleteAccount(passphrase: string): Promise<void>;
  /** Delete this account's device record on this device, and lock. Only the person's
   *  own confirmed click calls this. */
  forgetDevice(): Promise<void>;
  /** Another tab of this browser forgot this account's device record, or a read found
   *  it gone. The listener saves what is open and locks, as Lock vault does; with none,
   *  this locks at once. */
  onForgottenElsewhere(listener: () => void): () => void;
  /** A disconnect or Re-secure from this page moved the shared key to
   *  `version`: a proposal sealed under an older one can no longer be undone. */
  onSharedKeyMoved(listener: (version: number) => void): () => void;
  /**
   * A locked page, signed in to `accountId`: open the key this device kept, if
   * `resumeDecision` allows it under the lock time `timeoutMs` (null: never).
   * Whatever is kept and not opened is wiped. A page that has just loaded asks,
   * and so does a lock screen once another tab has unlocked
   * (`unlockedElsewhere`). A page that locked opens this way only then: an
   * idle lock keeps the key for a reload while another tab is in use, but the
   * page that locked stays locked. A lock that lands while this runs wins.
   */
  resume(here: {
    readonly accountId: string;
    readonly timeoutMs: number | null;
    /** Another tab has just unlocked this account. */
    readonly unlockedElsewhere?: boolean;
  }): Promise<ResumeDecision>;
  /** The person did something: the kept key's lock time counts from now. */
  markActive(): void;
  /** When the last activity this page knows of was (for a page that resumed,
   *  the one stored with the kept key), or `null` while locked. */
  lastActiveAt(): number | null;
  /**
   * What the key kept on this device says, for a page that holds the key: the
   * last activity in any tab while it is kept for this account; `"gone"` once
   * it has been wiped since this page kept or opened it (a lock, sign-out or
   * Forget in another tab, or the lock time passing with no tab in use), which
   * means the vault is locked in this browser; `"other-account"` once a sign-in
   * to another account in another tab has kept its key in its place (and moved
   * the session cookie to that account); null when nothing is known (no store,
   * locked, or this page wiped it itself).
   */
  keptActivity(): Promise<{ readonly lastActive: number } | "gone" | "other-account" | null>;
  /** Wipe the key kept on this device for a reload, now, and keep it in memory.
   *  An explicit lock or sign-out does this first, before anything it waits on. */
  forgetKept(): void;
  /**
   * Forget the key, here and as kept on this device. An idle lock passes
   * `ifIdleFor`, its period (null: never): the kept key then goes only if no
   * tab has been in use for that long, since another tab may still be.
   * `reason` is why, for the lock screen if this page is opened again, and
   * `page` the app page it locked on, for the unlock to go back to.
   */
  lock(opts?: {
    readonly ifIdleFor?: number | null;
    readonly reason?: LockReason | null;
    readonly page?: string | null;
  }): void;
  /** Why this tab locked and the app page it locked on, for the lock screen of
   *  `here`, until the tab unlocks or signs out (see `tabLockFor`): Back on the
   *  lock screen reaches older pages, some as a fresh page load, and an unlock
   *  goes back to where it locked, not to those. Null when it did not lock, or
   *  `here` was not reached by Back from it. */
  lockShown(here: string): TabLockShown | null;
  /** Reactive presence check for guards / resource sources. */
  isUnlocked(): boolean;
}
