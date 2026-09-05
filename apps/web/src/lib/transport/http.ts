/**
 * `HttpTransport` — the web implementation of the plaintext transport seam.
 *
 * It COMPOSES the existing ciphertext `api` client (the stable, tested HTTP +
 * session layer) and adds the crypto layer ABOVE it: it holds the content key in
 * a closure-private variable, seals plaintext under the correct associated data
 * before POSTing, and decrypts ciphertext responses back to plaintext. The
 * frontend above it never touches key material or ciphertext.
 *
 * Crypto is reused VERBATIM from `lib/crypto` — the `adFor*` builders and
 * `encrypt/decryptEnvelope` are imported, never re-implemented, so the AD
 * byte-layout keeps mirroring the Rust `ad_for_*` exactly. A future desktop
 * `IpcTransport` implements the same `Transport` interface with plaintext IPC and
 * no crypto here (the engine encrypts).
 */

import { createSignal } from "solid-js";
import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import type { createApiClient } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteCreateRequest, NoteMetadata, Proposal } from "@/lib/api/types";
import {
  adForMcpWrappedKey,
  adForOpUnderProposal,
  adForProposal,
  adForSnapshot,
  bytesToBase64,
  decryptEnvelope,
  deriveContentKey,
  EnvelopeError,
  encryptEnvelope,
} from "@/lib/crypto";
import { createDraftsGateway } from "./drafts";
import type { DraftBackend } from "./drafts-store";
import { TransportLockedError } from "./errors";
import type {
  CreateNoteInput,
  DecryptedSnapshot,
  PatchBodyInput,
  ProposalBodyResult,
  Transport,
  UnlockSecret,
} from "./types";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Content-addressed note id (mirrors the id the server would mint). */
function mintNoteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `note_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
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
  // Reactive "is unlocked" flag, per instance and kept in lock-step with `key`
  // (both flip together in unlock/lock), so guards reading `isUnlocked()` react
  // to this transport's own key state — no shared-signal divergence.
  const [unlocked, setUnlocked] = createSignal(false);

  function requireKey(): Uint8Array {
    if (!key) throw new TransportLockedError();
    return key;
  }

  const notes = {
    // Pass-through — no note-body crypto.
    list: api.notes.list,
    search: api.notes.search,
    updateMetadata: api.notes.updateMetadata,
    restore: api.notes.restore,
    delete: api.notes.delete,
    purge: api.notes.purge,
    opsSince: api.notes.opsSince,

    // Strict reader for a *sealed* snapshot: it always decrypts and surfaces a
    // failure loudly. It deliberately does NOT special-case an empty ciphertext
    // as an empty body — an empty ciphertext is unauthenticated (no MAC over
    // nothing), and a note can legitimately hold content at op_count 0 (an
    // import), so silently trusting a server-sent "" would let the server blank
    // a note into a silent-empty read and bait a destructive overwrite on the
    // next save. The only legitimate empty ciphertext is an unsealed composer
    // placeholder; reading that back is a composer-scoped concern (a reader that
    // can prove op_count 0 == fresh), not this general note reader.
    async readBody(noteId: string): Promise<DecryptedSnapshot> {
      const contentKey = requireKey();
      const snap = await api.notes.get(noteId);
      // Integrity: the AD is built from `snap.note_id`, so a server that
      // returned a *different* note under this id would still decrypt cleanly
      // against its own AD and hand back a valid-but-wrong body. Reject the
      // substitution here so every caller of the one reader is safe from it.
      // The requested note can't be shown either way, so this surfaces as
      // `not_found` (deliberately collapsing the tampering signal into the
      // existing missing-note UX, kept distinct from locked/decrypt errors).
      if (snap.note_id !== noteId) {
        throw new ApiErrorResponse(404, {
          code: "not_found",
          message: `server returned note ${snap.note_id} for requested ${noteId}`,
        });
      }
      const ad = adForSnapshot(snap.note_id, snap.snapshot_id);
      const plain = decryptEnvelope(snap.ciphertext, contentKey, ad);
      return {
        noteId: snap.note_id,
        snapshotId: snap.snapshot_id,
        opCount: snap.op_count,
        body: textDecoder.decode(plain),
      };
    },

    // Composer-scoped reader: like `readBody`, but tolerates the unsealed
    // placeholder a fresh composer starts as. `ciphertext === "" && op_count 0`
    // is an airtight "fresh" signal for composers (they never hold content at
    // op_count 0), so it returns an empty body with no key. Any OTHER empty
    // ciphertext (op_count >= 1) falls through to decrypt and fails loud — a
    // server can't blank a *saved* composer into a silent-empty read.
    async readComposerBody(noteId: string): Promise<DecryptedSnapshot> {
      const snap = await api.notes.get(noteId);
      if (snap.note_id !== noteId) {
        throw new ApiErrorResponse(404, {
          code: "not_found",
          message: `server returned note ${snap.note_id} for requested ${noteId}`,
        });
      }
      if (snap.ciphertext === "" && snap.op_count === 0) {
        return { noteId: snap.note_id, snapshotId: snap.snapshot_id, opCount: 0, body: "" };
      }
      const ad = adForSnapshot(snap.note_id, snap.snapshot_id);
      const plain = decryptEnvelope(snap.ciphertext, requireKey(), ad);
      return {
        noteId: snap.note_id,
        snapshotId: snap.snapshot_id,
        opCount: snap.op_count,
        body: textDecoder.decode(plain),
      };
    },

    async createNote(input: CreateNoteInput): Promise<NoteMetadata> {
      const noteId = mintNoteId();
      let initialSnapshot: NoteCreateRequest["initial_snapshot"];
      if (input.body === null) {
        // Keyless placeholder: no ciphertext at all, and no client snapshot id
        // (the server mints one) — no content key needed. The field is OMITTED
        // rather than sent as "": an empty string means "a seal was attempted
        // and produced nothing", which the server rejects, and rightly.
        initialSnapshot = { nonce: "", associated_data: "", op_count: 0 };
      } else {
        // Sealed: the client mints the snapshot id its AD binds.
        const snapshotId = crypto.randomUUID();
        initialSnapshot = {
          snapshot_id: snapshotId,
          ciphertext: encryptEnvelope(
            textEncoder.encode(input.body),
            requireKey(),
            adForSnapshot(noteId, snapshotId),
          ),
          nonce: "",
          associated_data: "",
          op_count: 0,
        };
      }
      let meta = await api.notes.create({
        note_id: noteId,
        type: input.type,
        initial_snapshot: initialSnapshot,
        initial_ops: [],
      });
      // Routing metadata is plaintext server-side; a follow-up patch applies it.
      const hasFrontmatter = input.frontmatter && Object.keys(input.frontmatter).length > 0;
      if (hasFrontmatter || input.path !== undefined) {
        meta = await api.notes.updateMetadata(noteId, {
          ...(hasFrontmatter ? { frontmatter: input.frontmatter } : {}),
          ...(input.path !== undefined ? { path: input.path } : {}),
        });
      }
      return meta;
    },

    async patchBody(noteId: string, input: PatchBodyInput): Promise<DecryptedSnapshot> {
      const snapshotId = crypto.randomUUID();
      const ciphertext = encryptEnvelope(
        textEncoder.encode(input.body),
        requireKey(),
        adForSnapshot(noteId, snapshotId),
      );
      const snap = await api.notes.patch(noteId, {
        snapshot: {
          snapshot_id: snapshotId,
          ciphertext,
          nonce: "",
          associated_data: "",
          op_count: input.opCount,
        },
        ops: [],
        previous_snapshot_id: input.previousSnapshotId,
      });
      // We hold the plaintext we just sealed — no need to re-decrypt.
      return {
        noteId,
        snapshotId: snap.snapshot_id,
        opCount: snap.op_count,
        body: input.body,
      };
    },
  } satisfies Transport["notes"];

  const proposals = {
    // Pass-through.
    list: api.proposals.list,
    reject: api.proposals.reject,
    dismiss: api.proposals.dismiss,
    undo: api.proposals.undo,

    // Resolves synchronously in practice (the ciphertext is already in hand);
    // `async` only to satisfy the interface's off-thread-capable contract.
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

    async accept(item: DecryptedProposal): Promise<string> {
      if (item.body === null) {
        throw new Error("Proposal body could not be decrypted — cannot accept.");
      }
      const { proposal } = item;
      const body = item.body;
      const contentKey = requireKey();

      if (proposal.target_note_id !== null) {
        // Edit: seal both a `replace_body` op (audit/undo, under the op AD) and a
        // materialised head snapshot (so the next read reflects the edit, under
        // the snapshot AD) — the server can't re-key op ciphertext under E2EE.
        const opCiphertext = encryptEnvelope(
          textEncoder.encode(body),
          contentKey,
          adForOpUnderProposal(proposal.proposal_id),
        );
        const snapshotId = crypto.randomUUID();
        const snapCiphertext = encryptEnvelope(
          textEncoder.encode(body),
          contentKey,
          adForSnapshot(proposal.target_note_id, snapshotId),
        );
        await api.proposals.accept(proposal.proposal_id, {
          edited_ops: [
            {
              kind: "replace_body",
              payload_ciphertext: opCiphertext,
              nonce: "",
              associated_data: "",
            },
          ],
          materialized_snapshot: { snapshot_id: snapshotId, ciphertext: snapCiphertext },
        });
        return proposal.target_note_id;
      }

      // New note: mint ids so the AD can be formed before create, seal, create,
      // set frontmatter, accept — rolling the note back on any post-create error.
      const noteId = mintNoteId();
      const snapshotId = crypto.randomUUID();
      const ciphertext = encryptEnvelope(
        textEncoder.encode(body),
        contentKey,
        adForSnapshot(noteId, snapshotId),
      );
      await api.notes.create({
        note_id: noteId,
        type: proposal.type ?? "capture",
        initial_snapshot: {
          snapshot_id: snapshotId,
          ciphertext,
          nonce: "",
          associated_data: "",
          op_count: 0,
        },
        initial_ops: [],
      });
      try {
        const fm = proposal.frontmatter;
        if (fm && Object.keys(fm).length > 0) {
          await api.notes.updateMetadata(noteId, { frontmatter: fm });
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

  // Drafts are client-local, not HTTP — composed from a shared factory so the
  // desktop transport reuses the same seal/prune behaviour rather than
  // reimplementing it. The key thunk never leaves `lib/transport`.
  const drafts = createDraftsGateway({ getKey: () => key, backend: draftBackend });

  const pairings = {
    // Pass-through.
    list: api.pairings.list,
    create: api.pairings.create,
    revoke: api.pairings.revoke,
    setLimits: api.pairings.setLimits,

    // Derive + wrap the content key for MCP escrow, entirely inside the
    // transport — the raw key is created, used, and zeroed here, so no key
    // bytes reach the component (the last webview-side key crypto, now sealed).
    async wrapContentKey(input: { accountId: string; passphrase: string }) {
      const { kdf_params } = await api.auth.loginParams(input.accountId);
      const contentKey = await deriveContentKey(input.passphrase, kdf_params);
      try {
        const pairingKey = new Uint8Array(32);
        crypto.getRandomValues(pairingKey);
        const wrappedContentKey = encryptEnvelope(
          contentKey,
          pairingKey,
          adForMcpWrappedKey(input.accountId),
        );
        const pairingKeyB64 = bytesToBase64(pairingKey);
        // The base64 string crosses the wire by design (the server unwraps for
        // a paired agent); zero the raw pairing-key buffer now.
        pairingKey.fill(0);
        return { wrappedContentKey, pairingKey: pairingKeyB64 };
      } finally {
        // Always zero the derived content key, even if wrapping throws.
        contentKey.fill(0);
      }
    },
    remint: api.pairings.remint,
  } satisfies Transport["pairings"];

  return {
    notes,
    proposals,
    drafts,
    pairings,

    // There is no notes directory on the web: the browser cannot be handed a
    // folder to keep files in. Refused rather than faked, so a caller that
    // needs one finds out here instead of getting a plausible-looking answer.
    vaultLocation: {
      root: () => Promise.reject(new Error("there is no notes directory on the web")),
      setRoot: () => Promise.reject(new Error("there is no notes directory on the web")),
      reindex: () => Promise.reject(new Error("there is no notes directory on the web")),
    },
    // Pass-through domains — no note-body crypto.
    folders: api.folders,
    sessions: api.sessions,
    account: api.account,
    auth: api.auth,
    billing: api.billing,
    siteConfig: api.siteConfig,

    async unlock(secret: UnlockSecret): Promise<void> {
      // Derive here (never in a component) so the content key only ever exists
      // inside this closure. The `key` escape hatch stays raw-bytes for tests.
      // NB derivation runs serially after the caller's passphrase-hash (the two
      // Argon2id passes used to run in Promise.all in the components) — that
      // parallelism was deliberately traded for key custody. Don't "optimise"
      // it by hoisting the derive back out; that re-exposes the key to the webview.
      const newKey =
        "key" in secret ? secret.key : await deriveContentKey(secret.passphrase, secret.kdfParams);
      if (key && key !== newKey) key.fill(0);
      key = newKey;
      setUnlocked(true);
    },
    lock(): void {
      if (key) key.fill(0);
      key = null;
      setUnlocked(false);
    },
    isUnlocked(): boolean {
      return unlocked();
    },
  };
}
