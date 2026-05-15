/**
 * Initial fixture data. One seeded account with a known passphrase hash
 * (the literal string "mock-hash-for-dev"), three notes, two proposals,
 * one paired MCP client.
 *
 * The ciphertext values are not real ciphertext — they're base64 of
 * marker strings ("encrypted:<plain>"). When Phase 2 frontend wires up
 * real client-side crypto, the seed switches to actually-encrypted blobs
 * so decrypt-path testing works end-to-end against the mock.
 *
 * The seeded account number is the documented dev login.
 */

import { reset, store } from "./store";

export const SEED_ACCOUNT_NUMBER = "ACRN-DEV1-MOCK-TEST-0001";
export const SEED_PASSPHRASE_HASH = "mock-hash-for-dev";
export const SEED_BEARER_TOKEN = "mock-session-token-dev";

const NOW = () => new Date().toISOString();
const fakeCiphertext = (plain: string) =>
  typeof btoa === "function" ? btoa(`encrypted:${plain}`) : `encrypted:${plain}`;

export function seed(): void {
  reset();
  const now = NOW();

  store.accounts.set(SEED_ACCOUNT_NUMBER, {
    account_id: SEED_ACCOUNT_NUMBER,
    status: "active",
    paid_through_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    last_login_at: now,
    created_at: now,
    passphrase_hash: SEED_PASSPHRASE_HASH,
    passphrase_salt: "mock-salt-dev",
  });

  const sessionId = "sess-dev-001";
  store.sessions.set(sessionId, {
    session_id: sessionId,
    account_id: SEED_ACCOUNT_NUMBER,
    created_at: now,
    last_seen_at: now,
    user_agent: "Mock dev session",
    is_current: true,
    bearer_token: SEED_BEARER_TOKEN,
  });
  store.tokenIndex.set(SEED_BEARER_TOKEN, sessionId);

  const noteSpecs = [
    {
      note_id: "note-001",
      type: "capture" as const,
      title: "First capture",
      path: "captures/2026-05-15",
    },
    {
      note_id: "note-002",
      type: "decision" as const,
      title: "Mock-layer pattern",
      path: "decisions/mock-layer",
    },
    {
      note_id: "note-003",
      type: "project" as const,
      title: "Mondview MVP",
      path: "projects/mondview-mvp",
    },
  ];

  for (const spec of noteSpecs) {
    store.notes.set(spec.note_id, {
      note_id: spec.note_id,
      type: spec.type,
      title_ciphertext: fakeCiphertext(spec.title),
      path: spec.path,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
    const snapshotId = `snap-${spec.note_id}-1`;
    store.snapshots.set(spec.note_id, {
      note_id: spec.note_id,
      snapshot_id: snapshotId,
      ciphertext: fakeCiphertext(`${spec.title} body`),
      nonce: "mock-nonce",
      associated_data: `${spec.note_id}|${snapshotId}`,
      op_count: 0,
      created_at: now,
    });
    store.ops.set(spec.note_id, []);
  }

  store.pairings.set("pair-001", {
    pairing_id: "pair-001",
    label: "Claude Code (dev)",
    created_at: now,
    last_used_at: now,
    revoked_at: null,
    bearer_token: "mock-mcp-token-dev",
    wrapped_content_key: fakeCiphertext("wrapped-key"),
  });

  const proposalSpecs = [
    { proposal_id: "prop-001", target: "note-002", body: "Proposed addition: latency simulator" },
    { proposal_id: "prop-002", target: null, body: "Proposed new note: error handling spec" },
  ];

  for (const spec of proposalSpecs) {
    store.proposals.set(spec.proposal_id, {
      proposal_id: spec.proposal_id,
      target_note_id: spec.target,
      pairing_id: "pair-001",
      body_ciphertext: fakeCiphertext(spec.body),
      nonce: "mock-nonce",
      associated_data: `${spec.proposal_id}|pair-001`,
      status: "pending",
      created_at: now,
      resolved_at: null,
      resolution_reason_ciphertext: null,
    });
  }
}
