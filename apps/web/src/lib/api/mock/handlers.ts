/**
 * Mock handlers for every endpoint in the API contract.
 *
 * Each handler matches on (method, path), reads the JSON body if present,
 * mutates the in-memory store, and returns a Response. Latency + failure
 * injection are applied by the install() wrapper, not here.
 *
 * Auth: handlers that require authentication are wrapped with withAuth(),
 * which extracts the bearer token (Authorization header, falling back to
 * the seed token when no header is present — convenient for opening dev
 * surfaces without going through the login flow first) and injects the
 * resolved MockSession. To exercise the unauthenticated code path, set an
 * Authorization header to a known-bad value or pass `noFallback: true`.
 *
 * Request body validation: the `as XxxRequest` casts on `await req.json()`
 * trust the caller's shape. Mocks aren't a security boundary; the real
 * Rust backend validates with serde.
 */

import { isUnderPath, rewriteDescendantPath } from "@/lib/notes/paths";
import {
  joinErrors,
  validateFrontmatter,
  validatePath,
  validateStructure,
} from "@/lib/notes/validate";
import { ACCOUNT_NUMBER_ALPHABET } from "@/lib/recovery-card";
import type { ApiError, ApiErrorCode } from "../errors";
import type {
  Account,
  AuthLoginParamsResponse,
  AuthLoginRequest,
  AuthLoginResponse,
  AuthSignupRequest,
  AuthSignupResponse,
  CheckoutCreateRequest,
  CheckoutCreateResponse,
  Folder,
  FolderDirMoveRequest,
  FolderSetting,
  FolderSettingUpsertRequest,
  McpPairing,
  NoteCreateRequest,
  NoteMetadata,
  NoteMetadataPatchRequest,
  NotePatchRequest,
  NoteSnapshot,
  Op,
  PairingCreateRequest,
  PairingCreateResponse,
  Proposal,
  ProposalRejectRequest,
  Session,
  SiteConfig,
} from "../types";
import { SEED_BEARER_TOKEN } from "./seed";
import { type MockFolderSetting, type MockProposal, type MockSession, store } from "./store";
import { publish as publishWsEvent } from "./ws";

/* ─────────────────────── Helpers ─────────────────────── */

const json = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  });

const error = (
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
): Response => {
  const body: ApiError = { code, message, ...(details !== undefined ? { details } : {}) };
  return json(body, { status });
};

// A declaration rather than an arrow like its neighbours, deliberately. The
// Solid plugin runs this file through a babel parser with JSX enabled, and
// there `const ok = <T>(...)` opens a JSX element, so the build dies on the
// `>` and the whole app fails to compile on a clean checkout. Disambiguating
// with `<T,>` does not survive, because the formatter deletes the comma. A
// function declaration is read the same way by both.
function ok<T>(body: T): Response {
  return json(body);
}
const noContent = (): Response => new Response(null, { status: 204 });

const newId = (prefix: string): string => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

// Generate account numbers in the SAME Crockford alphabet the real backend
// uses (shared from recovery-card). If this drifts from the validators, the
// mock silently produces numbers the validators accept but the real server
// never emits (and vice-versa) — exactly the bug that hid behind RFC 4648.
function randomBase32Segment(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += ACCOUNT_NUMBER_ALPHABET[byte & 0x1f];
  return out;
}

const newAccountId = (): string =>
  `ACRN-${randomBase32Segment()}-${randomBase32Segment()}-${randomBase32Segment()}-${randomBase32Segment()}`;

const now = (): string => new Date().toISOString();

/**
 * Extract the bearer token from a request. Order: Authorization header,
 * then the seed token as a dev-mode convenience. The seed-fallback means
 * unauthenticated requests in dev act as the seed user — set an explicit
 * `Authorization: Bearer <bad-token>` header to test the 401 path.
 *
 * Dev-only quirk: a hard page reload wipes the in-memory bearer (the
 * frontend keeps it in module memory only), so subsequent requests in
 * the same tab hit the seed-fallback and render the seed account. In
 * production, the real backend issues an HttpOnly cookie that persists
 * across reloads, so this gap closes naturally when the real server
 * lands — no frontend change required.
 */
function getBearerToken(req: Request): string {
  const auth = req.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7);
  return SEED_BEARER_TOKEN;
}

function requireSession(req: Request): MockSession | Response {
  const token = getBearerToken(req);
  const sessionId = store.tokenIndex.get(token);
  if (!sessionId) return error(401, "not_authenticated", "invalid session");
  const session = store.sessions.get(sessionId);
  if (!session) return error(401, "not_authenticated", "session not found");
  return session;
}

/**
 * Wrap a handler that needs an authenticated session. The wrapper resolves
 * the session up front; if auth fails it returns the 401 response and the
 * inner handler never runs.
 */
type AuthedHandler<Args extends unknown[]> = (
  session: MockSession,
  req: Request,
  ...args: Args
) => Promise<Response>;

function withAuth<Args extends unknown[]>(
  fn: AuthedHandler<Args>,
): (req: Request, ...args: Args) => Promise<Response> {
  return async (req, ...args) => {
    const result = requireSession(req);
    if (result instanceof Response) return result;
    return fn(result, req, ...args);
  };
}

function publicAccount(session: MockSession): Account {
  const account = store.accounts.get(session.account_id);
  if (!account) throw new Error("account missing for session");
  const { passphrase_hash: _h, kdf_params: _k, ...rest } = account;
  return rest;
}

function mintSession(accountId: string, userAgent: string | null, expiresAt: string | null = null) {
  const createdAt = now();
  const sessionId = newId("sess");
  const token = newId("tok");
  const record = {
    session_id: sessionId,
    account_id: accountId,
    created_at: createdAt,
    last_seen_at: createdAt,
    user_agent: userAgent,
    is_current: true,
    expires_at: expiresAt,
    bearer_token: token,
  };
  store.sessions.set(sessionId, record);
  store.tokenIndex.set(token, sessionId);
  return { record, token };
}

/** Session lifetime: long when "stay signed in", short otherwise. */
function sessionExpiry(remember: boolean): string {
  const days = remember ? 90 : 1;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

/* ─────────────────────── Auth ─────────────────────── */

async function handleAuthSignup(req: Request): Promise<Response> {
  const body = (await req.json()) as AuthSignupRequest;
  if (!body.passphrase_hash || body.passphrase_hash.length < 8) {
    return error(400, "passphrase_too_weak", "passphrase too weak");
  }
  if (!body.kdf_params || body.kdf_params.algorithm !== "argon2id") {
    return error(400, "invalid_input", "kdf_params missing or invalid");
  }

  const accountId = newAccountId();
  const createdAt = now();

  const accountRecord = {
    account_id: accountId,
    status: "active" as const,
    paid_through_at: null,
    last_login_at: createdAt,
    created_at: createdAt,
    passphrase_hash: body.passphrase_hash,
    kdf_params: body.kdf_params,
  };
  store.accounts.set(accountId, accountRecord);

  const { record: sessionRecord, token } = mintSession(accountId, req.headers.get("user-agent"));

  const { passphrase_hash: _h, kdf_params: _k, ...account } = accountRecord;
  const { bearer_token: _t, ...session } = sessionRecord;
  const response: AuthSignupResponse = { account, session, bearer_token: token };
  return ok(response);
}

async function handleAuthLoginParams(_req: Request, accountId: string): Promise<Response> {
  const account = store.accounts.get(accountId);
  // Deliberately vague: same error whether the account exists or not, to
  // resist enumeration. Real server mirrors this.
  if (!account || account.status === "closed") {
    return error(404, "not_found", "no such account");
  }
  const response: AuthLoginParamsResponse = { kdf_params: account.kdf_params };
  return ok(response);
}

async function handleAuthLogin(req: Request): Promise<Response> {
  const body = (await req.json()) as AuthLoginRequest;
  const account = store.accounts.get(body.account_id);

  if (!account || account.passphrase_hash !== body.passphrase_hash) {
    return error(401, "not_authenticated", "Account number or passphrase didn't match.");
  }
  if (account.status === "closed") {
    return error(401, "account_closed", "account is closed");
  }

  const accountSnapshot = { ...account, last_login_at: now() };
  store.accounts.set(account.account_id, accountSnapshot);

  const { record: sessionRecord, token } = mintSession(
    account.account_id,
    req.headers.get("user-agent"),
    sessionExpiry(body.remember !== false),
  );

  const { passphrase_hash: _h, kdf_params: _k, ...accountPublic } = accountSnapshot;
  const { bearer_token: _t, ...sessionPublic } = sessionRecord;
  const response: AuthLoginResponse = {
    account: accountPublic,
    session: sessionPublic,
    bearer_token: token,
  };
  return ok(response);
}

const handleAccountGet = withAuth(async (session) => ok(publicAccount(session)));

/* ─────────────────────── Sessions ─────────────────────── */

const handleSessionList = withAuth(async (session) => {
  const sessions: Session[] = [];
  for (const s of store.sessions.values()) {
    if (s.account_id !== session.account_id) continue;
    const { bearer_token: _t, ...rest } = s;
    sessions.push({ ...rest, is_current: s.session_id === session.session_id });
  }
  return ok(sessions);
});

const handleSessionRevoke = withAuth(async (session, _req, sessionId: string) => {
  const target = store.sessions.get(sessionId);
  if (!target || target.account_id !== session.account_id) {
    return error(404, "not_found", "session not found");
  }
  store.sessions.delete(sessionId);
  store.tokenIndex.delete(target.bearer_token);
  return noContent();
});

/* ─────────────────────── Notes ─────────────────────── */

const handleNotesList = withAuth(async (_session, _req, includeDeleted: boolean) =>
  ok([...store.notes.values()].filter((n) => (includeDeleted ? true : !n.deleted_at))),
);

const handleNotesSearch = withAuth(async (_session, _req, q: string, limit: number) => {
  if (!q.trim()) return ok([]);
  const lower = q.toLowerCase();
  const results = [...store.notes.values()]
    .filter((n) => !n.deleted_at)
    .filter((n) => {
      const path = (n.path ?? "").toLowerCase();
      const fm = JSON.stringify(n.frontmatter ?? {}).toLowerCase();
      const headings = JSON.stringify(n.structure ?? {}).toLowerCase();
      return lower
        .split(/\s+/)
        .every((tok) => path.includes(tok) || fm.includes(tok) || headings.includes(tok));
    })
    .slice(0, limit);
  return ok(results);
});

const handleNoteRestore = withAuth(async (_session, _req, noteId: string) => {
  const meta = store.notes.get(noteId);
  if (!meta) return error(404, "not_found", "note not found");
  const restored = { ...meta, deleted_at: null, updated_at: now() };
  store.notes.set(noteId, restored);
  return ok(restored);
});

const handleNotePurge = withAuth(async (_session, _req, noteId: string) => {
  const meta = store.notes.get(noteId);
  if (!meta) return error(404, "not_found", "note not found");
  store.notes.delete(noteId);
  store.snapshots.delete(noteId);
  store.ops.delete(noteId);
  return noContent();
});

const handleNoteGet = withAuth(async (_session, _req, noteId: string) => {
  const snapshot = store.snapshots.get(noteId);
  if (!snapshot) return error(404, "not_found", "note not found");
  return ok(snapshot);
});

const handleNoteCreate = withAuth(async (_session, req) => {
  const body = (await req.json()) as NoteCreateRequest;
  // Honour a client-supplied note_id (the real server does; the new-note accept
  // flow mints the id client-side so its AD can be formed before create), else mint.
  const noteId = body.note_id ?? newId("note");
  const createdAt = now();
  // Honour the client-supplied snapshot_id (the real server does, and the
  // envelope AD is bound to it) so a freshly-created note decrypts on read.
  // Fall back to a mint only when the client omits it (older tests).
  const snapshotId =
    typeof body.initial_snapshot.snapshot_id === "string" &&
    body.initial_snapshot.snapshot_id.length > 0
      ? body.initial_snapshot.snapshot_id
      : newId("snap");

  const metadata: NoteMetadata = {
    note_id: noteId,
    type: body.type,
    path: null,
    frontmatter: {},
    structure: null,
    created_at: createdAt,
    updated_at: createdAt,
    deleted_at: null,
  };
  store.notes.set(noteId, metadata);

  // Mirror the server: an omitted ciphertext is a placeholder and is stored as
  // empty, while an explicitly-empty one is rejected. The mock previously
  // accepted `""` for both, which is how a placeholder the server refuses went
  // unnoticed in dev and in the whole frontend suite.
  if (body.initial_snapshot.ciphertext === "") {
    return error(400, "invalid_input", "initial_snapshot.ciphertext must not be empty");
  }
  const snapshot: NoteSnapshot = {
    ...body.initial_snapshot,
    ciphertext: body.initial_snapshot.ciphertext ?? "",
    note_id: noteId,
    snapshot_id: snapshotId,
    created_at: createdAt,
  };
  store.snapshots.set(noteId, snapshot);

  const ops: Op[] = body.initial_ops.map((o) => ({
    ...o,
    op_id: newId("op"),
    note_id: noteId,
    created_at: createdAt,
  }));
  store.ops.set(noteId, ops);

  return ok(metadata);
});

const handleNotePatch = withAuth(async (_session, req, noteId: string) => {
  const existing = store.snapshots.get(noteId);
  if (!existing) return error(404, "not_found", "note not found");

  const body = (await req.json()) as NotePatchRequest;
  if (body.previous_snapshot_id !== existing.snapshot_id) {
    return error(409, "conflict", "note has been updated since this edit started");
  }

  // Client supplies snapshot_id because the AD bound into the envelope
  // depends on it. Fall back to a server mint when the client omits it
  // (back-compat for the older tests that didn't carry one).
  const snapshotId =
    typeof body.snapshot.snapshot_id === "string" && body.snapshot.snapshot_id.length > 0
      ? body.snapshot.snapshot_id
      : newId("snap");
  const updatedAt = now();
  const snapshot: NoteSnapshot = {
    ...body.snapshot,
    note_id: noteId,
    snapshot_id: snapshotId,
    created_at: updatedAt,
  };
  store.snapshots.set(noteId, snapshot);

  const newOps: Op[] = body.ops.map((o) => ({
    ...o,
    op_id: newId("op"),
    note_id: noteId,
    created_at: updatedAt,
  }));
  const ops = store.ops.get(noteId) ?? [];
  ops.push(...newOps);
  store.ops.set(noteId, ops);

  const meta = store.notes.get(noteId);
  if (meta) store.notes.set(noteId, { ...meta, updated_at: updatedAt });

  // Broadcast to other clients on this account; the origin's own tab is
  // excluded so its optimistic state isn't churned by its own echo.
  publishWsEvent(
    { type: "note.updated", note_id: noteId, snapshot_id: snapshotId },
    req.headers.get("x-client-id") ?? undefined,
  );

  return ok(snapshot);
});

const handleNoteOpsSince = withAuth(async (_session, _req, noteId: string, since: string) => {
  const ops = store.ops.get(noteId) ?? [];
  return ok(ops.filter((o) => o.created_at > since));
});

const handleNoteDelete = withAuth(async (_session, _req, noteId: string) => {
  const meta = store.notes.get(noteId);
  if (!meta) return error(404, "not_found", "note not found");
  store.notes.set(noteId, { ...meta, deleted_at: now() });
  return noContent();
});

const handleNoteMetadataPatch = withAuth(async (_session, req, noteId: string) => {
  const meta = store.notes.get(noteId);
  if (!meta) return error(404, "not_found", "note not found");
  if (meta.deleted_at !== null) return error(404, "not_found", "note is deleted");
  const body = (await req.json()) as NoteMetadataPatchRequest;
  const errors = joinErrors(
    body.path !== undefined ? validatePath(body.path) : [],
    body.frontmatter !== undefined ? validateFrontmatter(body.frontmatter) : [],
    body.structure !== undefined ? validateStructure(body.structure) : [],
  );
  if (errors.length > 0) {
    return error(400, "invalid_input", errors[0]?.reason ?? "invalid input", { errors });
  }
  const updated = {
    ...meta,
    ...(body.path !== undefined ? { path: body.path } : {}),
    ...(body.type !== undefined ? { type: body.type } : {}),
    ...(body.frontmatter !== undefined ? { frontmatter: body.frontmatter } : {}),
    ...(body.structure !== undefined ? { structure: body.structure } : {}),
    updated_at: now(),
  };
  store.notes.set(noteId, updated);

  // Metadata writes now emit `note.updated` too (origin-excluded), so other
  // devices reconcile their optimistic overlay; the writer's own tab is skipped.
  publishWsEvent(
    { type: "note.updated", note_id: noteId },
    req.headers.get("x-client-id") ?? undefined,
  );

  return ok(updated);
});

/* ─────────────────────── Proposals ─────────────────────── */

/**
 * FIXME(backend-pass): ownership invariant + rate limits deferred.
 *
 * All four mock handlers below (`list`, `accept`, `reject`, `dismiss`,
 * `undo`) accept any proposal id without verifying that the proposal's
 * pairing belongs to the authed session's account. The single-account
 * seed makes this invisible, but in a multi-tenant deployment the real
 * Rust backend MUST resolve `proposal.pairing_id → pairing.account_id`
 * and reject (404) when it doesn't match `session.account_id`.
 *
 * Also pending for the backend pass: per-pairing rate limits on
 * resolution endpoints. `undo` in particular is unbounded today —
 * idempotent on the mock, but a tight loop against a real server would
 * be free CPU. Wire the same rate-limit infra the MCP path uses.
 */
/**
 * Strip mock-only fields before sending a proposal on the wire. The
 * `force_conflict_on_accept` flag is a test affordance and must never
 * leak to the client (the real backend has no such concept).
 *
 * IMPORTANT: every handler that returns a proposal MUST route through
 * this helper. TypeScript will not catch a direct `ok(proposal)` with
 * a `MockProposal` because `MockProposal extends Proposal` is
 * structurally assignable — the flag silently appears in the wire
 * response. Grep `publicProposal` to confirm coverage when adding new
 * proposal-returning handlers.
 */
function publicProposal(proposal: MockProposal): Proposal {
  const { force_conflict_on_accept: _ignored, ...rest } = proposal;
  return rest;
}

const handleProposalsList = withAuth(async (_session, _req, statusFilter: string | null) => {
  let proposals = [...store.proposals.values()];
  if (statusFilter === "pending") {
    proposals = proposals.filter((p) => p.status === "pending");
  } else if (statusFilter === "resolved") {
    proposals = proposals.filter((p) => p.status !== "pending");
  }
  return ok(proposals.map(publicProposal));
});

// Note: edited_ops in the accept body would apply modified ops before snapshot
// rewrite. The mock doesn't simulate op application — it just transitions the
// proposal to accepted. The real server consumes edited_ops.
const handleProposalAccept = withAuth(async (_session, _req, proposalId: string) => {
  const proposal = store.proposals.get(proposalId);
  if (!proposal) return error(404, "not_found", "proposal not found");
  if (proposal.force_conflict_on_accept) {
    return error(409, "conflict", "Target note changed since proposal was created", {
      current_head_op_id: `head-${crypto.randomUUID().slice(0, 8)}`,
      changed_paragraphs: [
        {
          paragraph_id: "para-mock-001",
          preview: "The relevant paragraph has been edited since the agent read it.",
        },
      ],
    });
  }
  const updated: MockProposal = {
    ...proposal,
    status: "accepted",
    resolved_at: now(),
  };
  store.proposals.set(proposalId, updated);
  const wire = publicProposal(updated);
  publishWsEvent({ type: "proposal.resolved", proposal: wire });
  return ok(wire);
});

const handleProposalReject = withAuth(async (_session, req, proposalId: string) => {
  const proposal = store.proposals.get(proposalId);
  if (!proposal) return error(404, "not_found", "proposal not found");
  const body = (await req.json().catch(() => ({}))) as ProposalRejectRequest;
  const updated: MockProposal = {
    ...proposal,
    status: "rejected",
    resolved_at: now(),
    resolution_reason_ciphertext: body.reason_ciphertext ?? null,
  };
  store.proposals.set(proposalId, updated);
  const wire = publicProposal(updated);
  publishWsEvent({ type: "proposal.resolved", proposal: wire });
  return ok(wire);
});

const handleProposalDismiss = withAuth(async (_session, _req, proposalId: string) => {
  const proposal = store.proposals.get(proposalId);
  if (!proposal) return error(404, "not_found", "proposal not found");
  const updated: MockProposal = { ...proposal, status: "dismissed", resolved_at: now() };
  store.proposals.set(proposalId, updated);
  publishWsEvent({ type: "proposal.resolved", proposal: publicProposal(updated) });
  return noContent();
});

/**
 * Reverse the last accept/reject/dismiss on a proposal — used by the
 * reviewing surface's 10-second undo flow. Idempotent: undoing a
 * pending proposal is a no-op. Real backend will rebuild from the
 * stored `resolution_op_ids`; the mock just flips status back.
 */
const handleProposalUndo = withAuth(async (_session, _req, proposalId: string) => {
  const proposal = store.proposals.get(proposalId);
  if (!proposal) return error(404, "not_found", "proposal not found");
  if (proposal.status === "pending") return ok(publicProposal(proposal));
  const updated: MockProposal = {
    ...proposal,
    status: "pending",
    resolved_at: null,
    resolution_reason_ciphertext: null,
  };
  store.proposals.set(proposalId, updated);
  const wire = publicProposal(updated);
  // Undo re-introduces the proposal to the pending queue, so subscribers
  // should see it as a fresh `proposal.created` from their perspective.
  publishWsEvent({ type: "proposal.created", proposal: wire });
  return ok(wire);
});

/**
 * Dev-only: synthesise a new pending proposal, insert it into the
 * store, and publish a `proposal.created` event so the live-update
 * pipeline is demoable without scripting the console. Mirrors the
 * `force_conflict_on_accept` mock affordance — strictly never reaches
 * the real backend.
 *
 * Returns the wire-shape `Proposal` (mock-only fields stripped) so the
 * caller can show it in a toast if they care.
 */
export function mockEmitProposal(): Proposal {
  // Reuse the first available pairing; tests + seed both set pair-001.
  const pairing = store.pairings.values().next().value;
  if (!pairing) throw new Error("mockEmitProposal: no pairing seeded");
  const proposalId = newId("prop");
  const createdAt = now();
  const record: MockProposal = {
    proposal_id: proposalId,
    target_note_id: null,
    pairing_id: pairing.pairing_id,
    body_ciphertext: "",
    nonce: "",
    associated_data: "",
    status: "pending",
    created_at: createdAt,
    resolved_at: null,
    resolution_reason_ciphertext: null,
  };
  store.proposals.set(proposalId, record);
  const wire = publicProposal(record);
  publishWsEvent({ type: "proposal.created", proposal: wire });
  return wire;
}

/* ─────────────────────── Pairings ─────────────────────── */

const handlePairingsList = withAuth(async () => {
  const pairings: McpPairing[] = [];
  for (const p of store.pairings.values()) {
    const { bearer_token: _t, wrapped_content_key: _w, ...rest } = p;
    pairings.push(rest);
  }
  return ok(pairings);
});

const handlePairingCreate = withAuth(async (_session, req) => {
  const body = (await req.json()) as PairingCreateRequest;
  if (!body.label || !body.wrapped_content_key || !body.pairing_key) {
    return error(400, "invalid_input", "label, wrapped_content_key, and pairing_key required");
  }
  const pairingId = newId("pair");
  const token = newId("mcp-tok");
  const createdAt = now();

  const pairingRecord = {
    pairing_id: pairingId,
    label: body.label,
    created_at: createdAt,
    last_used_at: null,
    revoked_at: null,
    expires_at: expiryFromTtl(body.ttl_days ?? null),
    rate_limit_per_minute: 60,
    auto_accept_hourly_cap: 240,
    bearer_token: token,
    wrapped_content_key: body.wrapped_content_key,
    pairing_key: body.pairing_key,
  };
  store.pairings.set(pairingId, pairingRecord);

  const { bearer_token: _t, wrapped_content_key: _w, pairing_key: _p, ...pairing } = pairingRecord;
  const response: PairingCreateResponse = { pairing, bearer_token: token };
  return ok(response);
});

/**
 * `now + ttl` in RFC3339, mirroring the engine. `null` never expires.
 *
 * The mock computes this rather than echoing a server value because there is no
 * server: an interface that shows the expiry it will actually get has to get it
 * from somewhere in dev too.
 */
const expiryFromTtl = (ttlDays: number | null): string | null =>
  ttlDays === null ? null : new Date(Date.now() + ttlDays * 86_400_000).toISOString();

/**
 * Rotate a pairing's bearer, keeping the pairing. Refuses a revoked one: a
 * re-mint there would resurrect access the user deliberately ended.
 */
const handlePairingRemint = withAuth(async (_session, req, pairingId: string) => {
  const pairing = store.pairings.get(pairingId);
  if (!pairing || pairing.revoked_at !== null) {
    return error(404, "not_found", "pairing not found");
  }
  const body = (await req.json()) as { ttl_days?: number | null };
  const token = `mcp-tok-${pairingId}-${Math.random().toString(36).slice(2, 10)}`;
  const updated = {
    ...pairing,
    bearer_token: token,
    expires_at: expiryFromTtl(body.ttl_days ?? null),
  };
  store.pairings.set(pairingId, updated);
  const { bearer_token: _t, wrapped_content_key: _w, pairing_key: _p, ...view } = updated;
  const response: PairingCreateResponse = { pairing: view, bearer_token: token };
  return ok(response);
});

const handlePairingRevoke = withAuth(async (_session, _req, pairingId: string) => {
  const pairing = store.pairings.get(pairingId);
  if (!pairing) return error(404, "not_found", "pairing not found");
  store.pairings.set(pairingId, {
    ...pairing,
    revoked_at: now(),
    bearer_token: "",
    wrapped_content_key: "",
    pairing_key: "",
  });
  return noContent();
});

const handlePairingSetLimits = withAuth(async (_session, req, pairingId: string) => {
  const pairing = store.pairings.get(pairingId);
  if (!pairing || pairing.revoked_at) return error(404, "not_found", "pairing not found");
  const body = (await req.json()) as {
    rate_limit_per_minute: number;
    auto_accept_hourly_cap: number;
  };
  if (body.rate_limit_per_minute < 1 || body.rate_limit_per_minute > 600) {
    return error(400, "invalid_input", "rate_limit_per_minute must be 1–600");
  }
  if (body.auto_accept_hourly_cap < 0 || body.auto_accept_hourly_cap > 2000) {
    return error(400, "invalid_input", "auto_accept_hourly_cap must be 0–2000");
  }
  const updated = {
    ...pairing,
    rate_limit_per_minute: body.rate_limit_per_minute,
    auto_accept_hourly_cap: body.auto_accept_hourly_cap,
  };
  store.pairings.set(pairingId, updated);
  const { bearer_token: _t, wrapped_content_key: _w, pairing_key: _p, ...out } = updated;
  return ok(out);
});

/* ─────────────────────── Billing & site config ─────────────────────── */

async function handleSiteConfig(): Promise<Response> {
  const config: SiteConfig = {
    billing_enabled: true,
    pricing: {
      currency: "EUR",
      tiers: [
        { duration_days: 30, amount: 5, label: "1 month" },
        { duration_days: 90, amount: 12, label: "3 months" },
        { duration_days: 180, amount: 22, label: "6 months" },
        { duration_days: 365, amount: 40, label: "12 months" },
      ],
    },
  };
  return ok(config);
}

const handleCheckoutCreate = withAuth(async (session, req) => {
  const body = (await req.json()) as CheckoutCreateRequest;
  const response: CheckoutCreateResponse = {
    checkout_url: `https://mock-polar.example/checkout/${body.duration_days}d?session=${session.session_id}`,
  };
  return ok(response);
});

/* ─────────────────────── Folder settings ─────────────────────── */

const fsKey = (accountId: string, folderPath: string): string => `${accountId}/${folderPath}`;

const handleFolderSettingsList = withAuth(async (session) => {
  const out: FolderSetting[] = [];
  for (const s of store.folderSettings.values()) {
    if (s.account_id !== session.account_id) continue;
    out.push({
      folder_path: s.folder_path,
      auto_accept: s.auto_accept,
      agent_readable: s.agent_readable,
    });
  }
  out.sort((a, b) => a.folder_path.localeCompare(b.folder_path));
  return ok(out);
});

const handleFolderSettingsUpsert = withAuth(async (session, req) => {
  const body = (await req.json()) as FolderSettingUpsertRequest;
  if (!body.folder_path || body.folder_path.length === 0) {
    return error(400, "invalid_input", "folder_path: must not be empty");
  }
  const errors = validatePath(body.folder_path);
  if (errors.length > 0) {
    return error(400, "invalid_input", errors[0]?.reason ?? "invalid folder_path", { errors });
  }
  const key = fsKey(session.account_id, body.folder_path);
  const existing = store.folderSettings.get(key);
  // Trusting a folder no agent can see is refused server-side, because
  // auto-accept applies to proposals and an agent cannot propose into a folder
  // it cannot read. Mirrored here so the mock cannot disagree with the server.
  if (body.auto_accept && !resolveAgentReadable(session.account_id, body.folder_path)) {
    return error(
      400,
      "invalid_input",
      "share this folder with agents before trusting it: auto-accept applies to proposals, and an agent cannot propose into a folder it cannot see",
    );
  }
  const setting: MockFolderSetting = {
    account_id: session.account_id,
    folder_path: body.folder_path,
    auto_accept: body.auto_accept,
    // The two flags share a row: writing one must not reset the other.
    agent_readable: existing?.agent_readable ?? null,
  };
  store.folderSettings.set(key, setting);
  return ok({
    folder_path: setting.folder_path,
    auto_accept: setting.auto_accept,
    agent_readable: setting.agent_readable,
  });
});

/**
 * Nearest-ancestor-wins, mirroring `resolve_agent_readable` in the engine. A
 * second implementation is a drift risk, so it is deliberately tiny and reads
 * the same way: among the rules covering the path, the longest decides, and no
 * rule at all means unshared.
 */
const resolveAgentReadable = (accountId: string, path: string | null): boolean => {
  if (path === null) return false;
  let best: { length: number; readable: boolean } | null = null;
  for (const s of store.folderSettings.values()) {
    if (s.account_id !== accountId || s.agent_readable === null) continue;
    const covers = path === s.folder_path || path.startsWith(`${s.folder_path}/`);
    if (!covers) continue;
    if (best === null || s.folder_path.length > best.length) {
      best = { length: s.folder_path.length, readable: s.agent_readable };
    }
  }
  return best?.readable ?? false;
};

const handleFolderSharingSet = withAuth(async (session, req) => {
  const body = (await req.json()) as {
    folder_path: string;
    agent_readable: boolean | null;
  };
  if (!body.folder_path || body.folder_path.length === 0) {
    return error(400, "invalid_input", "folder_path: must not be empty");
  }
  const errors = validatePath(body.folder_path);
  if (errors.length > 0) {
    return error(400, "invalid_input", errors[0]?.reason ?? "invalid folder_path", { errors });
  }
  const key = fsKey(session.account_id, body.folder_path);
  const setting: MockFolderSetting = {
    account_id: session.account_id,
    folder_path: body.folder_path,
    auto_accept: store.folderSettings.get(key)?.auto_accept ?? false,
    agent_readable: body.agent_readable,
  };
  store.folderSettings.set(key, setting);
  return ok({
    folder_path: setting.folder_path,
    auto_accept: setting.auto_accept,
    agent_readable: setting.agent_readable,
  });
});

const handleFolderSettingsDelete = withAuth(async (session, _req, folderPath: string) => {
  const key = fsKey(session.account_id, folderPath);
  if (!store.folderSettings.has(key)) {
    return error(404, "not_found", "folder setting not found");
  }
  store.folderSettings.delete(key);
  return noContent();
});

/* ─────────────────────── Folders (declared/empty) ─────────────────────── */

const handleFoldersList = withAuth(async (session, _req, includeDeleted: boolean) => {
  const out: Folder[] = [];
  for (const f of store.folders.values()) {
    if (f.account_id !== session.account_id) continue;
    if (!includeDeleted && f.deleted_at !== null) continue;
    out.push({ folder_path: f.folder_path, deleted_at: f.deleted_at });
  }
  out.sort((a, b) => a.folder_path.localeCompare(b.folder_path));
  return ok(out);
});

const handleFoldersUpsert = withAuth(async (session, req) => {
  const body = (await req.json()) as { folder_path: string };
  if (!body.folder_path || body.folder_path.length === 0) {
    return error(400, "invalid_input", "folder_path: must not be empty");
  }
  const errors = validatePath(body.folder_path);
  if (errors.length > 0) {
    return error(400, "invalid_input", errors[0]?.reason ?? "invalid folder_path", { errors });
  }
  store.folders.set(fsKey(session.account_id, body.folder_path), {
    account_id: session.account_id,
    folder_path: body.folder_path,
    deleted_at: null,
  });
  return ok({ folder_path: body.folder_path, deleted_at: null });
});

const handleFoldersDelete = withAuth(async (session, _req, folderPath: string) => {
  const key = fsKey(session.account_id, folderPath);
  const when = now();
  // Folders are usually derived from note paths with no declared row, so trash
  // the marker if it exists or create a trashed one either way (mirrors the
  // server's upsert) — the cascade to the notes underneath is the real work.
  store.folders.set(key, {
    account_id: session.account_id,
    folder_path: folderPath,
    deleted_at: when,
  });
  for (const note of store.notes.values()) {
    if (note.deleted_at === null && isUnderPath(note.path, folderPath)) {
      store.notes.set(note.note_id, { ...note, deleted_at: when, updated_at: when });
    }
  }
  return noContent();
});

const handleFoldersRestore = withAuth(async (session, _req, folderPath: string) => {
  const key = fsKey(session.account_id, folderPath);
  const folder = store.folders.get(key);
  if (!folder || folder.deleted_at === null) {
    return error(404, "not_found", "folder not found");
  }
  const when = now();
  const restored = { ...folder, deleted_at: null as string | null };
  store.folders.set(key, restored);
  for (const note of store.notes.values()) {
    if (note.deleted_at !== null && isUnderPath(note.path, folderPath)) {
      store.notes.set(note.note_id, { ...note, deleted_at: null, updated_at: when });
    }
  }
  return ok({ folder_path: restored.folder_path, deleted_at: null });
});

const handleFoldersPurge = withAuth(async (session, _req, folderPath: string) => {
  const key = fsKey(session.account_id, folderPath);
  const folder = store.folders.get(key);
  if (!folder || folder.deleted_at === null) {
    return error(404, "not_found", "folder not found");
  }
  store.folders.delete(key);
  return noContent();
});

/**
 * Non-cascading folder-marker move (drag/drop reorg). Upserts the marker at
 * `to` (live, deleted_at null) and hard-deletes the `from` row — no soft
 * cascade to descendant notes (that belongs to trash-delete, not move). The
 * note-path rewrites are the client's separate per-note `updateMetadata`
 * calls. Guards the same self-subtree cycle the client guards: `to` must not
 * be `from` or inside `from`'s subtree. Validates both paths via `validatePath`.
 */
const handleFoldersMove = withAuth(async (session, req) => {
  const body = (await req.json()) as FolderDirMoveRequest;
  if (!body.from || body.from.length === 0) {
    return error(400, "invalid_input", "from: must not be empty");
  }
  if (!body.to || body.to.length === 0) {
    return error(400, "invalid_input", "to: must not be empty");
  }
  const fromErrors = validatePath(body.from);
  if (fromErrors.length > 0) {
    return error(400, "invalid_input", fromErrors[0]?.reason ?? "invalid from", {
      errors: fromErrors,
    });
  }
  const toErrors = validatePath(body.to);
  if (toErrors.length > 0) {
    return error(400, "invalid_input", toErrors[0]?.reason ?? "invalid to", {
      errors: toErrors,
    });
  }
  if (body.from === body.to) return error(400, "invalid_input", "from and to must differ");
  // Reject moving a folder into its own subtree (would cycle the prefix rewrite).
  if (isUnderPath(body.to, body.from)) {
    return error(400, "invalid_input", "cannot move a folder into its own subtree");
  }
  const toKey = fsKey(session.account_id, body.to);
  // Conflict: the destination is already an occupied folder (a live marker or
  // live notes already filed there).
  const markerAtTo = store.folders.get(toKey);
  const liveMarkerAtTo = markerAtTo != null && markerAtTo.deleted_at === null;
  const liveNoteAtTo = [...store.notes.values()].some(
    (n) => n.deleted_at === null && isUnderPath(n.path, body.to),
  );
  if (liveMarkerAtTo || liveNoteAtTo) {
    return error(409, "conflict", "a folder already exists at the target path");
  }
  const when = now();
  // Cascade descendant note paths (old prefix -> new prefix), boundary-aware,
  // so the marker move and the note rewrites are one atomic operation (matches
  // the real server's transactional move).
  for (const n of store.notes.values()) {
    if (n.deleted_at === null && isUnderPath(n.path, body.from)) {
      store.notes.set(n.note_id, {
        ...n,
        path: rewriteDescendantPath(n.path, body.from, body.to),
        updated_at: when,
      });
    }
  }
  store.folders.delete(fsKey(session.account_id, body.from));
  store.folders.set(toKey, {
    account_id: session.account_id,
    folder_path: body.to,
    deleted_at: null,
  });
  return ok({ folder_path: body.to, deleted_at: null });
});

/* ─────────────────────── Router ─────────────────────── */

type Route = {
  method: string;
  pattern: RegExp;
  handle: (req: Request, match: RegExpMatchArray, url: URL) => Promise<Response>;
};

const routes: Route[] = [
  { method: "POST", pattern: /^\/api\/v1\/auth\/signup$/, handle: (req) => handleAuthSignup(req) },
  { method: "POST", pattern: /^\/api\/v1\/auth\/login$/, handle: (req) => handleAuthLogin(req) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/auth\/login-params$/,
    handle: (req, _m, url) => handleAuthLoginParams(req, url.searchParams.get("account_id") ?? ""),
  },
  { method: "GET", pattern: /^\/api\/v1\/account$/, handle: (req) => handleAccountGet(req) },
  { method: "GET", pattern: /^\/api\/v1\/sessions$/, handle: (req) => handleSessionList(req) },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/sessions\/([^/]+)$/,
    handle: (req, m) => handleSessionRevoke(req, m[1] ?? ""),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/account\/notes$/,
    handle: (req, _m, url) => handleNotesList(req, url.searchParams.get("include_deleted") === "1"),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/account\/notes\/search$/,
    handle: (req, _m, url) =>
      handleNotesSearch(
        req,
        url.searchParams.get("q") ?? "",
        Number(url.searchParams.get("limit") ?? "20"),
      ),
  },
  { method: "POST", pattern: /^\/api\/v1\/notes$/, handle: (req) => handleNoteCreate(req) },
  {
    method: "GET",
    pattern: /^\/api\/v1\/notes\/([^/]+)$/,
    handle: (req, m) => handleNoteGet(req, m[1] ?? ""),
  },
  {
    method: "PATCH",
    pattern: /^\/api\/v1\/notes\/([^/]+)$/,
    handle: (req, m) => handleNotePatch(req, m[1] ?? ""),
  },
  {
    method: "PATCH",
    pattern: /^\/api\/v1\/notes\/([^/]+)\/metadata$/,
    handle: (req, m) => handleNoteMetadataPatch(req, m[1] ?? ""),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/notes\/([^/]+)\/ops$/,
    handle: (req, m, url) =>
      handleNoteOpsSince(req, m[1] ?? "", url.searchParams.get("since") ?? ""),
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/notes\/([^/]+)\/permanent$/,
    handle: (req, m) => handleNotePurge(req, m[1] ?? ""),
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/notes\/([^/]+)$/,
    handle: (req, m) => handleNoteDelete(req, m[1] ?? ""),
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/notes\/([^/]+)\/restore$/,
    handle: (req, m) => handleNoteRestore(req, m[1] ?? ""),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/account\/proposals$/,
    handle: (req, _m, url) => handleProposalsList(req, url.searchParams.get("status")),
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/proposals\/([^/]+)\/accept$/,
    handle: (req, m) => handleProposalAccept(req, m[1] ?? ""),
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/proposals\/([^/]+)\/reject$/,
    handle: (req, m) => handleProposalReject(req, m[1] ?? ""),
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/proposals\/([^/]+)$/,
    handle: (req, m) => handleProposalDismiss(req, m[1] ?? ""),
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/proposals\/([^/]+)\/undo$/,
    handle: (req, m) => handleProposalUndo(req, m[1] ?? ""),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/mcp\/pairings$/,
    handle: (req) => handlePairingsList(req),
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/mcp\/pairings$/,
    handle: (req) => handlePairingCreate(req),
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/mcp\/pairings\/([^/]+)$/,
    handle: (req, m) => handlePairingRevoke(req, m[1] ?? ""),
  },
  {
    method: "PATCH",
    pattern: /^\/api\/v1\/mcp\/pairings\/([^/]+)$/,
    handle: (req, m) => handlePairingSetLimits(req, m[1] ?? ""),
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/mcp\/pairings\/([^/]+)\/remint$/,
    handle: (req, m) => handlePairingRemint(req, m[1] ?? ""),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/folders\/settings$/,
    handle: (req) => handleFolderSettingsList(req),
  },
  {
    method: "PUT",
    pattern: /^\/api\/v1\/folders\/settings$/,
    handle: (req) => handleFolderSettingsUpsert(req),
  },
  {
    // Before the wildcard tail below, which would otherwise swallow it.
    method: "PUT",
    pattern: /^\/api\/v1\/folders\/settings\/sharing$/,
    handle: (req) => handleFolderSharingSet(req),
  },
  {
    // Wildcard tail: folder paths contain slashes, matching the server's
    // `/folders/settings/*folder_path` route. Segments are percent-decoded.
    method: "DELETE",
    pattern: /^\/api\/v1\/folders\/settings\/(.+)$/,
    handle: (req, m) =>
      handleFolderSettingsDelete(
        req,
        (m[1] ?? "")
          .split("/")
          .map((s) => decodeURIComponent(s))
          .join("/"),
      ),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/folders\/dirs$/,
    handle: (req, _m, url) =>
      handleFoldersList(req, url.searchParams.get("include_deleted") === "1"),
  },
  {
    method: "PUT",
    pattern: /^\/api\/v1\/folders\/dirs$/,
    handle: (req) => handleFoldersUpsert(req),
  },
  {
    // Restore and permanent must precede the generic soft-delete wildcard.
    method: "POST",
    pattern: /^\/api\/v1\/folders\/dirs\/restore\/(.+)$/,
    handle: (req, m) =>
      handleFoldersRestore(
        req,
        (m[1] ?? "")
          .split("/")
          .map((s) => decodeURIComponent(s))
          .join("/"),
      ),
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/folders\/dirs\/permanent\/(.+)$/,
    handle: (req, m) =>
      handleFoldersPurge(
        req,
        (m[1] ?? "")
          .split("/")
          .map((s) => decodeURIComponent(s))
          .join("/"),
      ),
  },
  {
    // Non-cascading folder-marker move (drag/drop reorg). Body carries both
    // paths, so no wildcard decode is needed; sits beside the other /dirs
    // sub-resources, ahead of the generic soft-delete wildcard.
    method: "POST",
    pattern: /^\/api\/v1\/folders\/dirs\/move$/,
    handle: (req) => handleFoldersMove(req),
  },
  {
    // Wildcard tail mirrors the server's `/folders/dirs/*folder_path`.
    method: "DELETE",
    pattern: /^\/api\/v1\/folders\/dirs\/(.+)$/,
    handle: (req, m) =>
      handleFoldersDelete(
        req,
        (m[1] ?? "")
          .split("/")
          .map((s) => decodeURIComponent(s))
          .join("/"),
      ),
  },
  { method: "GET", pattern: /^\/api\/v1\/site-config$/, handle: () => handleSiteConfig() },
  {
    method: "POST",
    pattern: /^\/api\/v1\/billing\/polar-checkout$/,
    handle: (req) => handleCheckoutCreate(req),
  },
];

export async function routeRequest(req: Request): Promise<Response | null> {
  const url = new URL(req.url, "http://localhost");
  for (const route of routes) {
    if (route.method !== req.method) continue;
    const match = url.pathname.match(route.pattern);
    if (match) return route.handle(req, match, url);
  }
  return null;
}
