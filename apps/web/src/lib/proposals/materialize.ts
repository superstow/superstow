/**
 * Accept a proposal: materialise its (possibly edited) body into the vault and
 * mark the proposal accepted. Owns both the write and the accept so callers
 * can't get the two halves out of step.
 *
 * Edit (target_note_id set) — encrypt the body as a `replace_body` op carried
 * inside the accept request. The server applies it atomically (conflict check,
 * op insert, updated_at bump, proposal marked accepted), so there is no window
 * where the note is updated but the proposal is still pending.
 *
 * New note (target_note_id null) — the client mints note_id + snapshot_id so
 * the AD can be formed before the create call, creates the note with the
 * proposed `type`, sets the proposed frontmatter (if any), then marks the
 * proposal accepted. If any step after the create fails, the freshly created
 * note is rolled back (purged) rather than left orphaned in the vault next to a
 * still-pending proposal.
 */

import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import { api } from "@/lib/api/client";
import { adForOpUnderProposal, adForSnapshot, encryptEnvelope } from "@/lib/crypto";

const textEncoder = new TextEncoder();

function generateNoteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `note_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Returns the affected note id — the target for edits, or the freshly minted
 * id for new notes — so callers (e.g. the supersede flow) can act on it.
 */
export async function acceptProposal(
  item: DecryptedProposal,
  contentKey: Uint8Array,
): Promise<string> {
  if (item.body === null) {
    throw new Error("Proposal body could not be decrypted — cannot accept.");
  }

  const { proposal } = item;
  const body = item.body;

  if (proposal.target_note_id !== null) {
    // Edit proposal: carry both (a) a replace_body op for the audit/undo/sync
    // log, sealed under the op AD, and (b) a materialised head snapshot of the
    // new body sealed under the snapshot AD — so the next read (which decrypts
    // the latest snapshot) reflects the accepted edit. The server can't re-key
    // the op ciphertext under E2EE, so the client seals both.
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

  // New note: mint IDs client-side so the AD can be formed before the create
  // request, create the note, then accept.
  const noteId = generateNoteId();
  const snapshotId = crypto.randomUUID();
  const ciphertext = encryptEnvelope(
    textEncoder.encode(body),
    contentKey,
    adForSnapshot(noteId, snapshotId),
  );
  // Honour the agent's proposed type (the triage gate validated it); fall back
  // to capture when none was proposed.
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
  // From here the note exists; set frontmatter then accept, rolling the note
  // back on any failure so a half-applied accept can't strand it.
  try {
    const fm = proposal.frontmatter;
    if (fm && Object.keys(fm).length > 0) {
      await api.notes.updateMetadata(noteId, { frontmatter: fm });
    }
    await api.proposals.accept(proposal.proposal_id, {});
  } catch (err) {
    // Best-effort rollback: if the purge itself fails, the original error is
    // still the one worth surfacing.
    try {
      await api.notes.purge(noteId);
    } catch {
      /* best-effort rollback */
    }
    throw err;
  }
  return noteId;
}
