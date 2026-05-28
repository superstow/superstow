/**
 * Materialise an accepted proposal into the notes vault and return the
 * ProposalAcceptRequest body the caller should forward to the server.
 *
 * Two cases:
 *
 * Edit (target_note_id set) — encrypt the proposal body as a `replace_body`
 * op inside the accept request. The server atomically: checks for conflicts,
 * inserts the op, bumps updated_at, and marks the proposal accepted. No
 * separate note patch is needed, so there is no window where the note is
 * updated but the proposal is still pending.
 *
 * New note (target_note_id null) — client mints both note_id and snapshot_id
 * so the AD can be computed before the create call. The body is encrypted
 * with the correct AD in a single create call; a separate patch is not
 * needed. The caller then marks the proposal accepted.
 */

import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import { api } from "@/lib/api/client";
import type { ProposalAcceptRequest } from "@/lib/api/types";
import { adForOpUnderProposal, adForSnapshot, encryptEnvelope } from "@/lib/crypto";

const textEncoder = new TextEncoder();

function generateNoteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `note_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function materializeProposal(
  item: DecryptedProposal,
  contentKey: Uint8Array,
): Promise<ProposalAcceptRequest> {
  if (item.body === null) {
    throw new Error("Proposal body could not be decrypted — cannot accept.");
  }

  const { proposal } = item;
  const body = item.body;

  if (proposal.target_note_id !== null) {
    // Edit proposal: encrypt body as an op carried inside the accept request.
    // The server applies it atomically after the conflict check, so updated_at
    // is only bumped once and the conflict check sees the pre-patch state.
    const ciphertext = encryptEnvelope(
      textEncoder.encode(body),
      contentKey,
      adForOpUnderProposal(proposal.proposal_id),
    );
    return {
      edited_ops: [
        {
          kind: "replace_body",
          payload_ciphertext: ciphertext,
          nonce: "",
          associated_data: "",
        },
      ],
    };
  }

  // New note: mint IDs client-side so the AD can be formed before the
  // create request is sent. Single create call, no placeholder needed.
  const noteId = generateNoteId();
  const snapshotId = crypto.randomUUID();
  const ciphertext = encryptEnvelope(
    textEncoder.encode(body),
    contentKey,
    adForSnapshot(noteId, snapshotId),
  );
  await api.notes.create({
    note_id: noteId,
    type: "capture",
    initial_snapshot: {
      snapshot_id: snapshotId,
      ciphertext,
      nonce: "",
      associated_data: "",
      op_count: 0,
    },
    initial_ops: [],
  });
  return {};
}
