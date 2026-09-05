/**
 * Initial fixture data, mirroring what the retired HTTP mock seeded so the
 * component suites keep their shape: one account, three notes, three
 * proposals, one paired MCP client.
 *
 * Everything is plaintext — the fake models the desktop engine, where there
 * is nothing to derive and nothing to seal on this side of the boundary.
 */

import { nowIso, reset, store } from "./store";

/** The seeded vault opens with this passphrase. */
export const SEED_PASSPHRASE = "correcthorsebatterystaple";
export const SEED_ACCOUNT_ID = "ACRN-TEST-FAKE-ENGINE-0001";

export function seed(): void {
  reset();
  const now = nowIso();

  store.vaultExists = true;
  store.account_id = SEED_ACCOUNT_ID;
  store.passphrase = SEED_PASSPHRASE;
  store.account = {
    account_id: SEED_ACCOUNT_ID,
    status: "active",
    paid_through_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    last_login_at: now,
    created_at: now,
  };

  const noteSpecs: ReadonlyArray<{
    note_id: string;
    type: "capture" | "decision" | "project" | "reference";
    title: string;
    path: string;
    frontmatter?: Record<string, unknown>;
  }> = [
    {
      note_id: "note-001",
      type: "capture",
      title: "First capture",
      path: "captures/2026-05-16",
      frontmatter: { captured_at: "2026-05-16", source: "browser" },
    },
    {
      note_id: "note-002",
      type: "decision",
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
      type: "project",
      title: "Mondview MVP",
      path: "projects/mondview-mvp",
      frontmatter: { status: "active", owner: "maintainer", due: "2026-09-01" },
    },
  ];

  for (const spec of noteSpecs) {
    store.notes.set(spec.note_id, {
      note_id: spec.note_id,
      type: spec.type,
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

  // Declared folder markers for the directories the seeded notes live in —
  // on a real vault the directory index declares a marker for every folder.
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
    type?: "capture" | "decision" | "project" | "reference";
    frontmatter?: import("@/lib/api/types").Frontmatter;
    force_conflict_on_accept?: boolean;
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
      type: "reference",
      frontmatter: {},
    },
    {
      proposal_id: "prop-003",
      target: "note-001",
      body: "Proposed paragraph rewrite (will conflict on accept)",
      force_conflict_on_accept: true,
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
      type: spec.type,
      frontmatter: spec.frontmatter,
      force_conflict_on_accept: spec.force_conflict_on_accept,
    });
  }
}
