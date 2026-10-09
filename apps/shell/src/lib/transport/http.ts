/**
 * `HttpTransport` — the web implementation of the plaintext transport seam.
 *
 * It COMPOSES the ciphertext `api` client (the HTTP + session layer) and adds
 * the crypto layer ABOVE it: it holds the content key in a closure-private
 * variable, seals plaintext under the correct associated data before sending,
 * and decrypts ciphertext responses back to plaintext. The frontend above it
 * never touches key material or ciphertext, and the server only ever stores
 * what this module sealed.
 *
 * Crypto is reused VERBATIM from `lib/crypto` — the `adFor*` builders and
 * `encrypt/decryptEnvelope` are imported, never re-implemented, so the AD
 * byte-layout keeps mirroring the Rust `ad_for_*` exactly.
 *
 * What the web does not do, it refuses loudly rather than faking: there is no
 * notes directory in a browser, no relay to provision, and minting a
 * server-side pairing is refused because it would hand the server a key it can
 * unwrap. Agents are meant to reach a web vault through a bridge the user runs;
 * that bridge is not built yet, so for now the web app has no agent path.
 */

import { createSignal } from "solid-js";
import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import type { createApiClient } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type {
  Frontmatter,
  NoteCreateRequest,
  NoteMetadata,
  NoteSnapshot,
  Proposal,
} from "@/lib/api/types";
import {
  adForOpUnderProposal,
  adForProposal,
  adForSnapshot,
  computePassphraseHash,
  decryptEnvelope,
  defaultKdfParams,
  deriveKek,
  EnvelopeError,
  encryptEnvelope,
  wrapContentKey,
} from "@/lib/crypto";
import { createDraftsGateway } from "./drafts";
import type { DraftBackend } from "./drafts-store";
import { TransportLockedError } from "./errors";
import type {
  CreateNoteInput,
  DecryptedSnapshot,
  PairingsGateway,
  PatchBodyInput,
  ProposalBodyResult,
  Transport,
  UnlockSecret,
} from "./types";
import { openContentKey } from "./web-key";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** A random client-minted note id. The client mints it so the snapshot's AD
 *  can bind it before the create is sent; the server validates the format. */
function mintNoteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `note_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** A whole domain the web app does not serve. Every call rejects with a clear
 *  message, so a screen that reaches for it fails visibly rather than
 *  rendering with nothing behind it. Never read one of these eagerly. */
function notOnWeb(capability: string): () => Promise<never> {
  return () => Promise.reject(new Error(`${capability} is not available in the web app`));
}

/** Reject a server that answered with a different note than the one asked
 *  for. The AD is built from `snap.note_id`, so a substituted note would
 *  decrypt cleanly against its own AD and hand back a valid-but-wrong body.
 *  Surfaces as `not_found`: the requested note cannot be shown either way. */
function assertSameNote(snap: NoteSnapshot, noteId: string): void {
  if (snap.note_id !== noteId) {
    throw new ApiErrorResponse(404, {
      code: "not_found",
      message: `server returned note ${snap.note_id} for requested ${noteId}`,
    });
  }
}

type ApiClient = ReturnType<typeof createApiClient>;

export interface HttpTransportConfig {
  readonly api: ApiClient;
  /** Draft storage substrate; defaults to the auto-selected module backend. */
  readonly draftBackend?: DraftBackend;
}

export function createHttpTransport({ api, draftBackend }: HttpTransportConfig): Transport {
  // The unlocked content key. Private to this closure — never exported, never
  // handed to a caller, and the only copy in the app. Zeroed on lock/replace.
  let key: Uint8Array | null = null;
  // Whose key it is. The wrap's AD is bound to the account, so re-wrapping on
  // a passphrase change needs the id the key was opened for.
  let keyAccountId: string | null = null;
  // Reactive "is unlocked" flag, kept in lock-step with `key` so guards reading
  // `isUnlocked()` react to this transport's own custody state.
  const [unlocked, setUnlocked] = createSignal(false);

  function requireKey(): Uint8Array {
    if (!key) throw new TransportLockedError();
    return key;
  }

  function openSnapshot(snap: NoteSnapshot): DecryptedSnapshot {
    const plain = decryptEnvelope(
      snap.ciphertext,
      requireKey(),
      adForSnapshot(snap.note_id, snap.snapshot_id),
    );
    return {
      noteId: snap.note_id,
      snapshotId: snap.snapshot_id,
      opCount: snap.op_count,
      body: textDecoder.decode(plain),
    };
  }

  function sealSnapshot(noteId: string, body: string): { snapshotId: string; ciphertext: string } {
    const snapshotId = crypto.randomUUID();
    const ciphertext = encryptEnvelope(
      textEncoder.encode(body),
      requireKey(),
      adForSnapshot(noteId, snapshotId),
    );
    return { snapshotId, ciphertext };
  }

  const notes = {
    // Pass-through: routing metadata is plaintext server-side.
    list: api.notes.list,
    search: api.notes.search,
    // `structure` never leaves the browser. Its "content_hash" is the
    // paragraph's own normalised text, not a hash, and its headings are note
    // text too, so sending it would put the body on the server in plaintext
    // beside the sealed copy. Section anchors therefore do not survive on the
    // web until the structure is fingerprinted under a key.
    updateMetadata: (noteId: string, patch: Record<string, unknown>) => {
      const { structure: _withheld, ...rest } = patch;
      return api.notes.updateMetadata(noteId, rest);
    },
    restore: api.notes.restore,
    delete: api.notes.delete,
    purge: api.notes.purge,
    opsSince: api.notes.opsSince,

    // Strict reader for a *sealed* snapshot. It deliberately does NOT treat an
    // empty ciphertext as an empty body: an empty ciphertext is unauthenticated,
    // and trusting a server-sent "" would let the server blank a note and bait
    // a destructive overwrite on the next save.
    async readBody(noteId: string): Promise<DecryptedSnapshot> {
      requireKey();
      const snap = await api.notes.get(noteId);
      assertSameNote(snap, noteId);
      return openSnapshot(snap);
    },

    // Composer-scoped reader: tolerates the unsealed placeholder a fresh
    // composer starts as. `ciphertext === "" && op_count 0` is an airtight
    // "fresh" signal for composers; any other empty ciphertext falls through to
    // decrypt and fails loud.
    async readComposerBody(noteId: string): Promise<DecryptedSnapshot> {
      const snap = await api.notes.get(noteId);
      assertSameNote(snap, noteId);
      if (snap.ciphertext === "" && snap.op_count === 0) {
        return { noteId: snap.note_id, snapshotId: snap.snapshot_id, opCount: 0, body: "" };
      }
      return openSnapshot(snap);
    },

    async createNote(input: CreateNoteInput): Promise<NoteMetadata> {
      const noteId = mintNoteId();
      let initialSnapshot: NoteCreateRequest["initial_snapshot"];
      if (input.body === null) {
        // Keyless placeholder: no ciphertext and no client snapshot id. The
        // field is OMITTED rather than sent as "": an empty string means "a
        // seal was attempted and produced nothing", which the server rejects.
        initialSnapshot = { nonce: "", associated_data: "", op_count: 0 };
      } else {
        const { snapshotId, ciphertext } = sealSnapshot(noteId, input.body);
        initialSnapshot = {
          snapshot_id: snapshotId,
          payload: ciphertext,
          nonce: "",
          associated_data: "",
          op_count: 0,
        };
      }
      const meta = await api.notes.create({
        note_id: noteId,
        type: input.type,
        initial_snapshot: initialSnapshot,
        initial_ops: [],
      });
      const hasFrontmatter = input.frontmatter && Object.keys(input.frontmatter).length > 0;
      if (!hasFrontmatter && input.path === undefined) return meta;
      // Path and frontmatter are a second request. If it fails, the create is
      // rolled back: otherwise the caller sees a failure while an unfiled note
      // stays behind, and every retry leaves another.
      try {
        return await api.notes.updateMetadata(noteId, {
          ...(hasFrontmatter ? { frontmatter: input.frontmatter } : {}),
          ...(input.path !== undefined ? { path: input.path } : {}),
        });
      } catch (err) {
        await api.notes.purge(noteId).catch(() => undefined);
        throw err;
      }
    },

    // `force` has no server counterpart yet: the server refuses a stale
    // `previous_snapshot_id` outright, which is the conservative behaviour.
    async patchBody(noteId: string, input: PatchBodyInput): Promise<DecryptedSnapshot> {
      const { snapshotId, ciphertext } = sealSnapshot(noteId, input.body);
      const snap = await api.notes.patch(noteId, {
        snapshot: {
          snapshot_id: snapshotId,
          payload: ciphertext,
          nonce: "",
          associated_data: "",
          op_count: input.opCount,
        },
        ops: [],
        previous_snapshot_id: input.previousSnapshotId,
      });
      // We hold the plaintext we just sealed — no need to re-decrypt.
      return { noteId, snapshotId: snap.snapshot_id, opCount: snap.op_count, body: input.body };
    },
  } satisfies Transport["notes"];

  const proposals = {
    list: api.proposals.list,
    // The reason stays client-side: sending it would mean sealing a field no
    // surface reads yet. The desktop engine ignores it too.
    reject: (proposalId: string) => api.proposals.reject(proposalId, {}),
    dismiss: api.proposals.dismiss,
    undo: async (proposalId: string) => {
      await api.proposals.undo(proposalId);
    },

    async readBody(proposal: Proposal): Promise<ProposalBodyResult> {
      const ad = adForProposal(proposal.proposal_id, proposal.pairing_id);
      try {
        const plain = decryptEnvelope(proposal.body_ciphertext, requireKey(), ad);
        return { body: textDecoder.decode(plain) };
      } catch (err) {
        if (err instanceof EnvelopeError) return { decryptError: err.code };
        return { decryptError: "decrypt_failed" };
      }
    },

    async accept(
      item: DecryptedProposal,
      opts?: { frontmatter?: Record<string, unknown>; type?: string; path?: string; body?: string },
    ): Promise<string> {
      if (item.body === null) {
        throw new Error("Proposal body could not be decrypted — cannot accept.");
      }
      const { proposal } = item;
      const body = opts?.body ?? item.body;
      const contentKey = requireKey();

      if (proposal.target_note_id !== null) {
        // Edit: seal both a `replace_body` op (audit/undo, under the op AD) and
        // a materialised head snapshot (so the next read reflects the edit) —
        // the server cannot re-key op ciphertext under end-to-end encryption.
        const targetId = proposal.target_note_id;
        const opCiphertext = encryptEnvelope(
          textEncoder.encode(body),
          contentKey,
          adForOpUnderProposal(proposal.proposal_id),
        );
        const { snapshotId, ciphertext } = sealSnapshot(targetId, body);
        await api.proposals.accept(proposal.proposal_id, {
          edited_ops: [
            {
              kind: "replace_body",
              payload_ciphertext: opCiphertext,
              nonce: "",
              associated_data: "",
            },
          ],
          materialized_snapshot: { snapshot_id: snapshotId, payload: ciphertext },
        });
        // The reviewer's frontmatter, when the rail was shown, lands on the
        // target note; the type and path of an edit belong to the note.
        // The accept has committed by now, so a failure here must not read as
        // a failed accept: retrying would hit a proposal that is no longer
        // pending. Say what actually happened instead.
        if (opts?.frontmatter) {
          try {
            await api.notes.updateMetadata(targetId, {
              frontmatter: opts.frontmatter as Frontmatter,
            });
          } catch {
            throw new Error(
              "Accepted, but the frontmatter changes could not be saved. Open the note to set them again.",
            );
          }
        }
        return targetId;
      }

      // New note: mint ids so the AD can be formed before create, then seal,
      // create, set metadata and accept — rolling the note back on any error
      // after the create.
      const noteId = mintNoteId();
      const { snapshotId, ciphertext } = sealSnapshot(noteId, body);
      await api.notes.create({
        note_id: noteId,
        type: opts?.type ?? proposal.type ?? "capture",
        initial_snapshot: {
          snapshot_id: snapshotId,
          payload: ciphertext,
          nonce: "",
          associated_data: "",
          op_count: 0,
        },
        initial_ops: [],
      });
      try {
        // The review rail's form values are the same shape the note stores;
        // the gateway types them loosely because the rail is type-agnostic.
        const frontmatter = (opts?.frontmatter as Frontmatter | undefined) ?? proposal.frontmatter;
        const path = opts?.path ?? proposal.path;
        const hasFrontmatter = frontmatter && Object.keys(frontmatter).length > 0;
        if (hasFrontmatter || path !== undefined) {
          await api.notes.updateMetadata(noteId, {
            ...(hasFrontmatter ? { frontmatter } : {}),
            ...(path !== undefined ? { path } : {}),
          });
        }
        await api.proposals.accept(proposal.proposal_id, {});
      } catch (err) {
        try {
          await api.notes.purge(noteId);
        } catch {
          /* best-effort rollback */
        }
        throw err;
      }
      return noteId;
    },
  } satisfies Transport["proposals"];

  // Drafts are client-local, not HTTP: sealed under the working-copy AD and
  // kept in IndexedDB. The key thunk never leaves `lib/transport`.
  const drafts = createDraftsGateway({ getKey: () => key, backend: draftBackend });

  // Listing is harmless and read eagerly (to label a proposal's origin), so it
  // passes through. Minting is refused: a server-side pairing means handing the
  // server a key it can unwrap, which is exactly what the web app promises not
  // to do. Agents will connect through a user-run bridge, not yet built.
  const pairings: PairingsGateway = {
    list: api.pairings.list,
    create: notOnWeb("Creating a server-side MCP pairing") as PairingsGateway["create"],
    remint: notOnWeb("Re-minting a server-side MCP pairing") as PairingsGateway["remint"],
    revoke: api.pairings.revoke,
    setLimits: api.pairings.setLimits,
  };

  return {
    notes,
    proposals,
    drafts,
    pairings,
    folders: api.folders,
    sessions: api.sessions,
    account: api.account,
    auth: api.auth,
    billing: api.billing,
    siteConfig: api.siteConfig,

    // A browser cannot be handed a folder to keep files in.
    vaultLocation: {
      root: notOnWeb("A notes directory"),
      setRoot: notOnWeb("A notes directory"),
      reindex: notOnWeb("A notes directory"),
      revealInFileManager: notOnWeb("Revealing files"),
    },
    // The desktop's relay connection has no web counterpart.
    relay: {
      status: notOnWeb("The relay"),
      provision: notOnWeb("The relay"),
      push: notOnWeb("The relay"),
      pull: notOnWeb("The relay"),
      disable: notOnWeb("The relay"),
    },

    async unlock(secret: UnlockSecret): Promise<void> {
      // The web opens the key here, never in a component, so it only ever
      // exists inside this closure. The passphrase derives a KEK, which opens
      // the account's wrap; an unfinished signup gets its key and door now.
      if (!secret.kdfParams || !secret.accountId) {
        throw new Error("the web app needs the account id and KDF parameters to unlock");
      }
      const accountId = secret.accountId;
      const newKey = await openContentKey(
        {
          listWraps: api.account.keyWraps,
          createPassphraseWrap: api.account.createPassphraseWrap,
          hasNotes: async () => (await api.notes.list({ include_deleted: true })).length > 0,
        },
        { passphrase: secret.passphrase, accountId, kdfParams: secret.kdfParams },
      );
      if (key && key !== newKey) key.fill(0);
      key = newKey;
      keyAccountId = accountId;
      setUnlocked(true);
    },
    async changePassphrase({ current, next }) {
      // A private copy, not the live buffer: the Argon2id runs below take
      // seconds, and a lock in that gap zeroes `key` in place. Wrapping the
      // live buffer then would upload a door onto an all-zero key and make
      // every note unreadable. The copy is checked against the live key after
      // the wait, so a lock or an account switch aborts the change instead.
      const live = requireKey();
      const accountId = keyAccountId;
      if (!accountId) throw new TransportLockedError();
      const contentKey = live.slice();
      try {
        // The current hash is computed under the account's current
        // parameters; the new one, and the new door, under fresh ones with a
        // new salt.
        const { kdf_params: currentParams } = await api.auth.loginParams(accountId);
        const newParams = defaultKdfParams();
        const kek = await deriveKek(next, newParams);
        let wrapped: string;
        let currentHash: string;
        let newHash: string;
        try {
          [currentHash, newHash] = await Promise.all([
            computePassphraseHash(current, currentParams),
            computePassphraseHash(next, newParams),
          ]);
          if (key !== live || keyAccountId !== accountId) throw new TransportLockedError();
          wrapped = wrapContentKey(contentKey, kek, accountId);
        } finally {
          kek.fill(0);
        }
        const res = await api.account.changePassphrase({
          current_passphrase_hash: currentHash,
          new_passphrase_hash: newHash,
          new_kdf_params: newParams,
          new_wrapped_key: wrapped,
        });
        return { revokedSessions: res.revoked_sessions };
      } finally {
        contentKey.fill(0);
      }
    },
    lock(): void {
      if (key) key.fill(0);
      key = null;
      keyAccountId = null;
      setUnlocked(false);
    },
    isUnlocked(): boolean {
      return unlocked();
    },
  };
}
