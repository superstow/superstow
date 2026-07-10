/**
 * Initial fixture data. One seeded account with a known passphrase, three
 * notes, two proposals, one paired MCP client.
 *
 * The seed account's `passphrase_hash` is computed at seed time from the
 * real Argon2id KDF, so the dev-login flow (Step 1 of signup minus the
 * minting step) round-trips through `api.auth.login`.
 *
 * Seeded note bodies use the real envelope (XChaCha20-Poly1305 + AD
 * binding) — the seed account's content key is derived once per process
 * and the bodies encrypted at seed time. Proposal bodies, MCP wrapped
 * keys, and note title fields stay as placeholders for now; their
 * envelope AD shapes land with the surfaces that consume them.
 */

import {
  adForProposal,
  adForSnapshot,
  bytesToBase64,
  computePassphraseHash,
  defaultKdfParams,
  deriveContentKey,
  encryptEnvelope,
} from "@/lib/crypto";
import type { KdfParams } from "../types";
import { reset, store } from "./store";

/** Stable across the dev session so the login flow can round-trip. */
export const SEED_ACCOUNT_NUMBER = "ACRN-A3F2-7B7C-4D6E-2F2C";
export const SEED_PASSPHRASE = "correcthorsebatterystaple";
export const SEED_BEARER_TOKEN = "mock-session-token-dev";

/**
 * Deterministic seed KdfParams. Real signup mints a random salt per
 * account; the seed reuses a fixed salt so the precomputed hash stays
 * stable across seeds within a session.
 */
export const SEED_KDF_PARAMS: KdfParams = {
  ...defaultKdfParams(),
  salt: "U2VlZFNhbHRGb3JEZXY=", // base64 "SeedSaltForDev"
};

const NOW = () => new Date().toISOString();
const placeholderCiphertext = (plain: string) =>
  typeof btoa === "function" ? btoa(`encrypted:${plain}`) : `encrypted:${plain}`;

/**
 * Argon2id is the slowest thing in `seed()`. The seed passphrase and KDF
 * params are fixed for the session, so the derived hash never changes —
 * compute it once per process and reuse on every reseed (dev HMR reloads,
 * test beforeEach). Same caching applies to the seed content key.
 */
let cachedSeedHash: string | null = null;
let cachedSeedContentKey: Uint8Array | null = null;

export async function seed(): Promise<void> {
  reset();
  const now = NOW();

  if (cachedSeedHash === null || cachedSeedContentKey === null) {
    [cachedSeedHash, cachedSeedContentKey] = await Promise.all([
      computePassphraseHash(SEED_PASSPHRASE, SEED_KDF_PARAMS),
      deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS),
    ]);
  }
  const passphraseHash = cachedSeedHash;
  const contentKey = cachedSeedContentKey;

  store.accounts.set(SEED_ACCOUNT_NUMBER, {
    account_id: SEED_ACCOUNT_NUMBER,
    status: "active",
    paid_through_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    last_login_at: now,
    created_at: now,
    passphrase_hash: passphraseHash,
    kdf_params: SEED_KDF_PARAMS,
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
    expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(),
  });
  store.tokenIndex.set(SEED_BEARER_TOKEN, sessionId);

  // A second seeded session (a "different device") so the account-panel
  // surface has something it can list as revokable. Bearer token is not
  // active in tokenIndex because we don't need this session to be
  // authenticatable — it just needs to appear in /sessions output.
  const otherSessionId = "sess-dev-002";
  store.sessions.set(otherSessionId, {
    session_id: otherSessionId,
    account_id: SEED_ACCOUNT_NUMBER,
    created_at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    last_seen_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
    user_agent: "Firefox on Linux",
    is_current: false,
    bearer_token: "mock-other-session-token",
    expires_at: new Date(Date.now() + 87 * 86_400_000).toISOString(),
  });

  const noteSpecs: ReadonlyArray<{
    note_id: string;
    type: "capture" | "decision" | "project" | "reference";
    title: string;
    path: string;
    frontmatter?: Record<string, string | number | boolean | null | ReadonlyArray<string>>;
    /** Agent provenance, for a note created from an accepted proposal. */
    origin?: { pairing_id: string; model?: string; prompt_hint?: string; session_id?: string };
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
      // Created by an agent proposal auto-accepted into a trusted folder.
      origin: {
        pairing_id: "pair-001",
        model: "claude-opus-4.8",
        prompt_hint: "scaffold the MVP project note",
        session_id: "a4f1e0c2-7d3b-4e19-9c05-3f9a2b1c8e7d",
      },
    },
  ];

  for (const spec of noteSpecs) {
    const snapshotId = `snap-${spec.note_id}-1`;
    const ad = adForSnapshot(spec.note_id, snapshotId);
    const body = `${spec.title} body`;
    const envelope = encryptEnvelope(body, contentKey, ad);

    store.notes.set(spec.note_id, {
      note_id: spec.note_id,
      type: spec.type,
      // Title ciphertext placeholder — real envelope shape lands with the
      // editor that produces titles.
      title_ciphertext: placeholderCiphertext(spec.title),
      path: spec.path,
      frontmatter: spec.frontmatter ?? {},
      structure: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      origin: spec.origin,
    });
    store.snapshots.set(spec.note_id, {
      note_id: spec.note_id,
      snapshot_id: snapshotId,
      // The whole envelope (version ‖ nonce ‖ ad_length ‖ ad ‖ ciphertext)
      // travels in `ciphertext` as a single base64 blob — that's how the
      // envelope spec defines transport. The top-level `nonce` and
      // `associated_data` fields on the wire type are vestigial under
      // this scheme: the cipher's nonce is inside the envelope, and the
      // AD is reconstructed by the server from routing IDs (it doesn't
      // need to be sent). Slated to drop from the wire type when the
      // editor surface lands; until then, populate with the AD bytes (for
      // routing visibility) and leave nonce empty.
      ciphertext: envelope,
      nonce: "",
      associated_data: bytesToBase64(ad),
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
    rate_limit_per_minute: 60,
    auto_accept_hourly_cap: 240,
    bearer_token: "mock-mcp-token-dev",
    wrapped_content_key: placeholderCiphertext("wrapped-key"),
    pairing_key: placeholderCiphertext("pairing-key"),
  });

  const proposalSpecs: ReadonlyArray<{
    proposal_id: string;
    target: string | null;
    body: string;
    type?: "capture" | "decision" | "project" | "reference";
    frontmatter?: Record<string, string | number | boolean | null | ReadonlyArray<string>>;
    hints?: ReadonlyArray<import("../types").ProposalHint>;
    force_conflict_on_accept?: boolean;
    model?: string;
    prompt_hint?: string;
    session_id?: string;
  }> = [
    {
      proposal_id: "prop-001",
      target: "note-002",
      body: "Proposed addition: latency simulator",
      model: "claude-opus-4.8",
      prompt_hint: "add a latency simulator to the mock layer",
      session_id: "b81d5c93-2f6a-4c07-8ab4-1e2d3c4b5a69",
      hints: [
        {
          kind: "overlap",
          similar_notes: [{ note_id: "note-003", path: "projects/mondview-mvp", similarity: 0.82 }],
        },
      ],
    },
    {
      proposal_id: "prop-002",
      target: null,
      body: "Proposed new note: error handling spec",
      // A new-note proposal carries its proposed type; reference has no required
      // fields, so it validates clean by default (schema tests inject issues via
      // a working copy). Edits (prop-001/003) leave type unset.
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
    const ad = adForProposal(spec.proposal_id, "pair-001");
    const envelope = encryptEnvelope(spec.body, contentKey, ad);
    store.proposals.set(spec.proposal_id, {
      proposal_id: spec.proposal_id,
      target_note_id: spec.target,
      pairing_id: "pair-001",
      body_ciphertext: envelope,
      // `nonce` and `associated_data` on the wire type are vestigial under
      // the single-blob envelope scheme — the cipher's nonce lives inside
      // the envelope and the AD is reconstructed by the server from the
      // routing IDs. Same caveat as the snapshot path; both fields drop
      // from the wire type at the backend pass.
      nonce: "",
      associated_data: bytesToBase64(ad),
      status: "pending",
      created_at: now,
      resolved_at: null,
      resolution_reason_ciphertext: null,
      type: spec.type,
      frontmatter: spec.frontmatter,
      hints: spec.hints,
      force_conflict_on_accept: spec.force_conflict_on_accept,
      model: spec.model,
      prompt_hint: spec.prompt_hint,
      session_id: spec.session_id,
    });
  }
}
