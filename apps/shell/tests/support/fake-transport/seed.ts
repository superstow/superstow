/**
 * Initial fixture data: one account signed in once, three notes, three
 * proposals, and the one agent those proposals came from.
 *
 * Everything is plaintext — what the transport hands to components.
 */

import { nowIso, reset, store } from "./store";

/** The seeded vault opens with this passphrase. */
export const SEED_PASSPHRASE = "correcthorsebatterystaple";
export const SEED_ACCOUNT_ID = "ACRN-TEST-FAKE-TRANSPORT-0001";
/** What the server's login params would answer for the seeded account. */
export const SEED_KDF_PARAMS: import("@/lib/api/types").KdfParams = {
  algorithm: "argon2id",
  v: 19,
  t: 2,
  m: 19_456,
  p: 1,
  salt: "AAAAAAAAAAAAAAAAAAAAAA==",
};

export function seed(): void {
  reset();
  const now = nowIso();

  store.account_id = SEED_ACCOUNT_ID;
  store.passphrase = SEED_PASSPHRASE;
  store.account = {
    account_id: SEED_ACCOUNT_ID,
    status: "active",
    paid_through_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    last_login_at: now,
    created_at: now,
  };

  store.sessions.set("sess-001", {
    session_id: "sess-001",
    account_id: SEED_ACCOUNT_ID,
    created_at: now,
    last_seen_at: now,
    user_agent: null,
    is_current: true,
  });

  const noteSpecs: ReadonlyArray<{
    note_id: string;
    title: string;
    path: string;
    frontmatter?: Record<string, unknown>;
  }> = [
    {
      note_id: "note-001",
      title: "First capture",
      path: "captures/2026-05-16",
      frontmatter: { captured_at: "2026-05-16", source: "browser" },
    },
    {
      note_id: "note-002",
      title: "Mock-layer pattern",
      path: "decisions/mock-layer",
      frontmatter: {
        status: "accepted",
        decided_at: "2026-05-16",
        deciders: ["maintainer"],
      },
    },
    {
      note_id: "note-003",
      title: "Superstow MVP",
      path: "projects/superstow-mvp",
      frontmatter: { status: "active", owner: "maintainer", due: "2026-09-01" },
    },
  ];

  for (const spec of noteSpecs) {
    store.notes.set(spec.note_id, {
      note_id: spec.note_id,
      path: spec.path,
      frontmatter: spec.frontmatter ?? {},
      structure: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      body: `${spec.title} body`,
      snapshot_id: `snap-${spec.note_id}-1`,
      op_count: 0,
    });
  }

  // Declared folder markers for the directories the seeded notes live in.
  for (const folderPath of ["captures", "decisions", "projects"]) {
    store.folders.set(folderPath, { folder_path: folderPath, deleted_at: null });
  }

  store.pairings.set("pair-001", {
    pairing_id: "pair-001",
    label: "Claude Code (dev)",
    created_at: now,
    last_used_at: now,
    revoked_at: null,
    expires_at: null,
    rate_limit_per_minute: 60,
    auto_accept_hourly_cap: 240,
  });

  const proposalSpecs: ReadonlyArray<{
    proposal_id: string;
    target: string | null;
    body: string;
    frontmatter?: import("@/lib/api/types").Frontmatter;
    /** The head the agent read: one that is not the note's now conflicts on accept. */
    base_snapshot_id?: string;
  }> = [
    {
      proposal_id: "prop-001",
      target: "note-002",
      body: "Proposed addition: latency simulator",
    },
    {
      proposal_id: "prop-002",
      target: null,
      body: "Proposed new note: error handling spec",
      frontmatter: {},
    },
    {
      proposal_id: "prop-003",
      target: "note-001",
      body: "Proposed paragraph rewrite (will conflict on accept)",
      base_snapshot_id: "snap-note-001-read-by-the-agent",
    },
  ];

  for (const spec of proposalSpecs) {
    store.proposals.set(spec.proposal_id, {
      proposal_id: spec.proposal_id,
      target_note_id: spec.target,
      pairing_id: "pair-001",
      body: spec.body,
      status: "pending",
      created_at: now,
      resolved_at: null,
      resolution_reason_ciphertext: null,
      auto_accepted: false,
      frontmatter: spec.frontmatter,
      base_snapshot_id: spec.base_snapshot_id,
    });
  }
}
