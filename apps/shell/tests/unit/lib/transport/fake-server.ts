/**
 * A just-enough fake of the server's HTTP surface for the web transport tests.
 *
 * It keeps what the real server keeps and nothing more: sealed bytes, version
 * counters, access levels, timestamps. Batches are all-or-nothing with the same
 * version rules as `superstow_db::sealed`, so a transport that plans against a
 * stale read gets the same 409 the real server would give it.
 */

import { vi } from "vitest";
import type { Access, KdfParams } from "@/lib/api/types";
import {
  adForVaultDoc,
  decryptEnvelope,
  deriveKek,
  encryptEnvelope,
  unwrapContentKey,
} from "@/lib/crypto";

export type Recorded = {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | undefined;
};

type FakeWrap = { method: string; wrapped_key: string; kdf_params: KdfParams };

type FakeNote = {
  note_id: string;
  meta: string | null;
  meta_version: number;
  access: Access;
  seal_key: number;
  deleted_at: string | null;
  updated_at: string;
  /** When it was made, in order; a seeded note has the fixed stamp. */
  created_at?: string;
  snapshot: {
    snapshot_id: string;
    payload: string;
    op_count: number;
    seal_key: number;
    /** On a re-seal: the snapshot that first wrote this text, as on the server. */
    body_of?: string;
    /** When it was written; a seeded or created head has the fixed stamp. */
    created_at?: string;
  };
  /** The snapshots the head replaced, oldest first: the note's history. */
  earlier?: Array<FakeNote["snapshot"]>;
  /** Set on a note a bridge created. */
  origin?: { pairing_id: string };
  /** False for a note a bridge filed until the browser writes its level. */
  level_confirmed?: boolean;
};

type FakeDoc = { payload: string; version: number };

const STAMP = "2026-10-10T00:00:00Z";

/** The approval secret tests approve a bridge with: what a real bridge's link carries. */
export const APPROVAL_SECRET = "TESTSECRET000000";

export function installFakeServer(initialKdf: KdfParams) {
  const calls: Recorded[] = [];
  const notes = new Map<string, FakeNote>();
  const docs = new Map<string, FakeDoc>();
  let substitute: string | null = null;
  // Proposals waiting for review, as the server lists them. A test files them.
  const waiting: Array<Record<string, unknown>> = [];
  // Settled proposals, as History lists them.
  const resolved: Array<Record<string, unknown>> = [];
  // The note the next accepts are for: the fake keeps no proposals, so a test
  // names the target to have an accept checked against its key.
  let acceptTarget: string | null = null;
  // The text the proposal read: the real server refuses an accept once the head
  // carries other text. A re-seal or a rename keeps it.
  let acceptBody = "";
  // The agent a new note's accept records as the note's origin: the pairing the
  // tests' proposals come from.
  const acceptPairing = "pair_1";
  const bodyOf = (n: FakeNote) => n.snapshot.body_of ?? n.snapshot.snapshot_id;
  // How many heads one response carries, as the real server's size budget.
  let headsCap = Number.POSITIVE_INFINITY;
  // The head each accepted proposal replaced, for its undo.
  const undone = new Map<string, FakeNote["snapshot"]>();
  let sharedKeyVersion = 1;
  // Whether a rotation must wrap for exactly the active bridges, as on the
  // real server. The bridge tests turn it on for every test; off here because
  // the other suites connect no bridges.
  let exactBridges = false;
  // The account's plan, as `GET /billing` answers it; null answers an error.
  let plan: "free" | "paid" | "no plans" | null = "paid";
  const bridges: Array<{
    bridge_id: string;
    label: string;
    public_key: string;
    fingerprint: string;
    shared_key_version: number;
    wrapped: string;
    revoked_at: string | null;
  }> = [];
  const requests: Array<{
    request_id: string;
    public_key: string;
    fingerprint: string;
    label: string;
  }> = [];
  // Requests already approved: the real server answers 404 to another try.
  const approved = new Set<string>();
  let tick = 0;
  const wraps: FakeWrap[] = [];
  let kdf = initialKdf;

  const json = (status: number, value: unknown) =>
    new Response(value === undefined ? null : JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });
  const conflict = (details: unknown) =>
    json(409, { code: "conflict", message: "the vault changed since it was read", details });

  const nextStamp = () => `2026-10-10T00:00:${String(++tick).padStart(2, "0")}Z`;

  const record = (n: FakeNote) => ({
    note_id: n.note_id,
    meta: n.meta,
    meta_version: n.meta_version,
    access: n.access,
    seal_key: n.seal_key,
    created_at: n.created_at ?? STAMP,
    updated_at: n.updated_at,
    deleted_at: n.deleted_at,
    head_snapshot_id: n.snapshot.payload === "" ? null : n.snapshot.snapshot_id,
    ...(n.origin ? { origin: n.origin } : {}),
    level_confirmed: n.level_confirmed ?? true,
  });

  // A revoked bridge still holds the current shared key: as on the server,
  // nothing new goes under a shared key until it rotates.
  const rotationOwed = () =>
    bridges.some((b) => b.revoked_at !== null && b.shared_key_version === sharedKeyVersion);

  const snapshotWire = (noteId: string, snap: FakeNote["snapshot"]) => ({
    note_id: substitute ?? noteId,
    snapshot_id: snap.snapshot_id,
    ciphertext: snap.payload,
    seal_key: snap.seal_key,
    nonce: "",
    associated_data: "",
    op_count: snap.op_count,
    created_at: snap.created_at ?? STAMP,
  });
  const snapshotOf = (noteId: string) => {
    const n = notes.get(noteId);
    return n ? snapshotWire(noteId, n.snapshot) : null;
  };
  /** A new head, the old one kept in the note's history, as on the server. */
  const moveHead = (n: FakeNote, next: FakeNote["snapshot"]) => {
    n.earlier ??= [];
    n.earlier.push(n.snapshot);
    n.snapshot = { ...next, created_at: nextStamp() };
  };
  /** The note's versions as the server lists them on a server without plans:
   *  one per text, newest first, dated by its first copy and opened from its
   *  newest. */
  const versionsOf = (n: FakeNote) => {
    const byBody = new Map<string, { first: string; newest: string }>();
    for (const snap of [...(n.earlier ?? []), n.snapshot]) {
      const body = snap.body_of ?? snap.snapshot_id;
      const seen = byBody.get(body);
      if (seen) seen.newest = snap.snapshot_id;
      else byBody.set(body, { first: snap.created_at ?? STAMP, newest: snap.snapshot_id });
    }
    return [...byBody].reverse().map(([body, v]) => ({
      snapshot_id: v.newest,
      body_id: body,
      created_at: v.first,
      current: body === bodyOf(n),
    }));
  };
  const snapshotResponse = (noteId: string) => {
    const snap = snapshotOf(noteId);
    return snap ? json(200, snap) : json(404, { code: "not_found", message: "no note" });
  };

  type Settle = { proposal_id: string; undo_meta?: string; resolved_at?: string };

  /** What a batch that settles a move does to the proposal, or the refusal, as
   *  `moves::settle` on the server: decided first, done only if the batch lands. */
  function settleMove(
    settle: { accept?: Settle; undo?: Settle },
    changes: ReadonlyArray<Record<string, unknown>>,
  ): Response | (() => void) {
    const refuse = (message: string, details?: unknown) =>
      json(400, { code: "invalid_input", message, details });
    const s = (settle.accept ?? settle.undo) as Settle;
    const from = settle.accept ? waiting : resolved;
    const at = from.findIndex((p) => p.proposal_id === s.proposal_id);
    const row = from[at];
    if (!row || (settle.undo && row.resolved_at !== s.resolved_at)) {
      return [...waiting, ...resolved].some((p) => p.proposal_id === s.proposal_id)
        ? refuse("the proposal is settled", { already_settled: true })
        : json(404, { code: "not_found", message: "proposal not found" });
    }
    if (!changes.some((c) => c.note_id === row.target_note_id && c.meta !== undefined)) {
      return refuse("the batch does not move the proposal's note");
    }
    return () => {
      from.splice(at, 1);
      (settle.accept ? resolved : waiting).push({
        ...row,
        status: settle.accept ? "accepted" : "pending",
        resolved_at: settle.accept ? nextStamp() : null,
        auto_accepted: false,
        move: s.undo_meta ? { undo_meta: s.undo_meta } : {},
      });
    };
  }

  function applyBatch(body: Record<string, unknown>): Response {
    const changes = (body.notes as Array<Record<string, unknown>> | undefined) ?? [];
    const writes = (body.docs as Array<Record<string, unknown>> | undefined) ?? [];
    const checks = (body.doc_checks as Array<Record<string, unknown>> | undefined) ?? [];
    // The server's own refusals, so a malformed batch fails here as it would there.
    const invalid = (message: string) => json(400, { code: "invalid_input", message });
    if (changes.length === 0 && writes.length === 0) return invalid("the batch is empty");
    const ids = new Set<unknown>();
    for (const c of changes) {
      if (ids.has(c.note_id)) return invalid("note appears twice");
      ids.add(c.note_id);
      const changes_something =
        c.meta !== undefined ||
        c.access !== undefined ||
        c.trashed !== undefined ||
        c.seal_key !== undefined ||
        c.snapshot !== undefined;
      if (c.purge && changes_something) return invalid("a purge cannot also change the note");
      if (!c.purge && !changes_something) return invalid("the change changes nothing");
      const text = c.snapshot as { edited?: boolean } | undefined;
      if (text && c.seal_key === undefined && !text.edited) return invalid("must name its key");
    }
    const settles = body.settle_move
      ? settleMove(body.settle_move as Parameters<typeof settleMove>[0], changes)
      : null;
    if (settles instanceof Response) return settles;
    const staleNotes = changes
      .filter((c) => notes.get(c.note_id as string)?.meta_version !== c.expected_version)
      .map((c) => c.note_id);
    const staleDocs = [...checks, ...writes]
      .filter((d) => (docs.get(d.name as string)?.version ?? 0) !== d.expected_version)
      .map((d) => d.name);
    // A re-seal must start from the current head, as on the server.
    for (const c of changes) {
      const snap = c.snapshot as Record<string, string> | undefined;
      const n = notes.get(c.note_id as string);
      if (snap && n && n.snapshot.snapshot_id !== snap.previous_snapshot_id) {
        staleNotes.push(c.note_id);
      }
    }
    const rotation = body.rotation as
      | {
          shared_key_version: number;
          wraps: Array<{ pairing_id: string; wrapped_shared_key: string }>;
        }
      | undefined;
    // Anything new under a shared key: a head, metadata on a row that stays on
    // one, or the rules bridges read. An un-share names key 0, and runs.
    const sealsShared = (c: Record<string, unknown>) =>
      typeof c.seal_key === "number"
        ? c.seal_key > 0
        : (c.meta !== undefined || c.snapshot !== undefined) &&
          (notes.get(c.note_id as string)?.seal_key ?? 0) > 0;
    const docsSent = (body.docs as Array<{ name: string }> | undefined) ?? [];
    if (
      !rotation &&
      rotationOwed() &&
      (changes.some(sealsShared) || docsSent.some((d) => d.name === "shared_rules"))
    ) {
      return conflict({ rotation_owed: true });
    }
    // Stale before the rotation's own checks, as on the server: a stale note was
    // not re-sealed, and is read again (409), not refused as left behind (400).
    if (staleNotes.length > 0 || staleDocs.length > 0) {
      return conflict({ notes: staleNotes, docs: staleDocs });
    }
    if (rotation) {
      // A step forward of any size, as on the server: Re-secure sharing moves past a
      // mark the server fell behind.
      if (rotation.shared_key_version <= sharedKeyVersion) {
        return conflict({ shared_key_version: sharedKeyVersion });
      }
      const active = bridges
        .filter((b) => b.revoked_at === null)
        .map((b) => b.bridge_id)
        .sort();
      const given = rotation.wraps.map((w) => w.pairing_id).sort();
      if (exactBridges && JSON.stringify(given) !== JSON.stringify(active)) {
        return conflict({ bridges: active });
      }
      // The real server refuses a rotation that leaves out a proposal waiting under
      // its current key.
      const named = (rotation as { pending_proposals?: ReadonlyArray<string> }).pending_proposals;
      if (
        waiting.some(
          (p) => p.seal_key === sharedKeyVersion && !named?.includes(p.proposal_id as string),
        )
      ) {
        return conflict({});
      }
      // The real server refuses a rotation that leaves a live note under an
      // older shared key.
      const left = [...notes.values()].filter((n) => {
        const c = changes.find((x) => x.note_id === n.note_id);
        if (c?.purge) return false;
        const trashed = c?.trashed === undefined ? n.deleted_at !== null : c.trashed === true;
        const key = typeof c?.seal_key === "number" ? c.seal_key : n.seal_key;
        return !trashed && key > 0 && key !== rotation.shared_key_version;
      }).length;
      if (left > 0) return invalid(`${left} shared notes were not re-sealed under the new key`);
    }
    const now = nextStamp();
    const out = { notes: [] as unknown[], docs: [] as unknown[] };
    for (const c of changes) {
      const id = c.note_id as string;
      const n = notes.get(id) as FakeNote;
      if (c.purge) {
        notes.delete(id);
        out.notes.push({ note_id: id, meta_version: null });
        continue;
      }
      if (typeof c.meta === "string") n.meta = c.meta;
      if (typeof c.access === "string") {
        n.access = c.access as Access;
        n.level_confirmed = (c.level_confirmed as boolean | undefined) ?? true;
      }
      if (typeof c.seal_key === "number") n.seal_key = c.seal_key;
      const snap = c.snapshot as
        | { snapshot_id: string; payload: string; edited?: boolean }
        | undefined;
      if (snap) {
        moveHead(n, {
          snapshot_id: snap.snapshot_id,
          payload: snap.payload,
          op_count: n.snapshot.op_count + (snap.edited ? 1 : 0),
          seal_key: n.seal_key,
          ...(snap.edited ? {} : { body_of: bodyOf(n) }),
        });
      }
      if (c.trashed === true) n.deleted_at ??= now;
      if (c.trashed === false) n.deleted_at = null;
      n.meta_version += 1;
      // As on the server: new metadata moves it, and a rotation's re-seal does not.
      if ((typeof c.meta === "string" || snap?.edited) && !rotation) n.updated_at = now;
      out.notes.push({ note_id: id, meta_version: n.meta_version });
    }
    for (const d of writes) {
      const version = (docs.get(d.name as string)?.version ?? 0) + 1;
      docs.set(d.name as string, { payload: d.payload as string, version });
      out.docs.push({ name: d.name, version });
    }
    if (rotation) {
      sharedKeyVersion = rotation.shared_key_version;
      for (const w of rotation.wraps) {
        const b = bridges.find((x) => x.bridge_id === w.pairing_id);
        if (b) {
          b.wrapped = w.wrapped_shared_key;
          b.shared_key_version = sharedKeyVersion;
        }
      }
    }
    // The server's invariant: a live note's key fits its level.
    for (const c of changes) {
      const n = notes.get(c.note_id as string);
      if (!n || n.deleted_at !== null) continue;
      const want = n.access === "private" ? 0 : sharedKeyVersion;
      if (n.seal_key !== want) {
        return json(400, { code: "invalid_input", message: `wrong key for ${n.note_id}` });
      }
    }
    settles?.();
    return json(200, out);
  }

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = init?.method ?? "GET";
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    calls.push({ method, path, body });

    if (method === "POST" && path === "/notes") {
      const noteId = body?.note_id as string;
      if (notes.has(noteId)) return conflict(null);
      if (typeof body?.seal_key === "number" && body.seal_key > 0 && rotationOwed()) {
        return conflict({ rotation_owed: true });
      }
      const rulesVersion = body?.rules_version;
      if (rulesVersion !== undefined && (docs.get("access_rules")?.version ?? 0) !== rulesVersion) {
        return conflict({ docs: ["access_rules"] });
      }
      const snap = body?.initial_snapshot as Record<string, unknown>;
      const meta = (body?.meta as string | undefined) ?? null;
      const access = (body?.access as Access | undefined) ?? "private";
      const sealKey = (body?.seal_key as number | undefined) ?? 0;
      if (sealKey !== (access === "private" ? 0 : sharedKeyVersion)) {
        return json(400, { code: "invalid_input", message: "wrong key for its level" });
      }
      const made = nextStamp();
      const n: FakeNote = {
        note_id: noteId,
        meta,
        meta_version: meta !== null || body?.access ? 1 : 0,
        access,
        seal_key: sealKey,
        deleted_at: null,
        updated_at: made,
        created_at: made,
        snapshot: {
          snapshot_id: (snap.snapshot_id as string) ?? "server-minted",
          payload: (snap.payload as string) ?? "",
          op_count: 0,
          seal_key: sealKey,
        },
      };
      notes.set(noteId, n);
      return json(201, record(n));
    }
    if (method === "POST" && path === "/notes/batch") return applyBatch(body ?? {});
    if (method === "POST" && path === "/notes/heads") {
      const ids = (body?.note_ids as string[] | undefined) ?? [];
      return json(
        200,
        [...new Set(ids)]
          .map(snapshotOf)
          .filter((s) => s !== null)
          .slice(0, headsCap),
      );
    }

    const noteId = path.match(/^\/notes\/([^/]+)$/)?.[1];
    if (noteId && method === "GET") return snapshotResponse(noteId);
    if (noteId && method === "PATCH") {
      const n = notes.get(noteId);
      if (!n) return json(404, { code: "not_found", message: "no note" });
      const snap = body?.snapshot as Record<string, unknown>;
      if (typeof snap.seal_key === "number" && snap.seal_key !== n.seal_key) {
        return conflict({ seal_key: n.seal_key });
      }
      if (n.seal_key > 0 && rotationOwed()) return conflict({ rotation_owed: true });
      // No details on this one, as on the server.
      if (body?.previous_snapshot_id !== n.snapshot.snapshot_id) return conflict(null);
      moveHead(n, {
        snapshot_id: snap.snapshot_id as string,
        payload: snap.payload as string,
        op_count: (snap.op_count as number) + 1,
        seal_key: n.seal_key,
      });
      n.updated_at = nextStamp();
      return snapshotResponse(noteId);
    }
    const history = path.match(/^\/notes\/([^/]+)\/versions(?:\/([^/]+))?$/);
    if (history && method === "GET") {
      const n = notes.get(history[1] as string);
      if (!n || n.deleted_at !== null) return json(404, { code: "not_found", message: "no note" });
      if (history[2] === undefined) {
        return json(200, { versions: versionsOf(n), session_gap_seconds: 600 });
      }
      const snap = [...(n.earlier ?? []), n.snapshot].find((s) => s.snapshot_id === history[2]);
      return snap
        ? json(200, snapshotWire(n.note_id, snap))
        : json(404, { code: "not_found", message: "no version" });
    }

    if (path === "/account/proposals" && method === "GET") {
      const status = url.searchParams.get("status");
      return json(200, status === "pending" ? waiting : resolved);
    }
    const proposalId = path.match(/^\/proposals\/([^/]+)\/(accept|undo|reject)$/);
    if (proposalId && method === "POST" && proposalId[2] === "reject") {
      // One a test filed is settled once, as on the server: a second reject, from
      // another tab say, is refused. One it did not file is taken as it comes.
      const id = proposalId[1];
      const at = waiting.findIndex((p) => p.proposal_id === id);
      if (at >= 0) {
        const [row] = waiting.splice(at, 1);
        const settled = { ...row, status: "rejected", resolved_at: STAMP };
        resolved.push(settled);
        return json(200, settled);
      }
      if (resolved.some((p) => p.proposal_id === id)) {
        return json(400, { code: "invalid_input", message: "proposal is not pending" });
      }
      return json(200, {});
    }
    if (/^\/proposals\/[^/]+$/.test(path) && method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (proposalId && method === "POST" && proposalId[2] === "accept") {
      // A new note's accept names the note the browser made, and the server
      // records the proposal's agent on it: once, on a note with none.
      if (typeof body?.note_id === "string") {
        const made = notes.get(body.note_id);
        if (!made) return json(404, { code: "not_found", message: "note not found" });
        if (made.origin) return json(400, { code: "invalid_input", message: "has an origin" });
        made.origin = { pairing_id: acceptPairing };
        // History lists it, with the time an undo checks the note against.
        const id = proposalId[1] as string;
        const row = waiting.find((p) => p.proposal_id === id) ?? { proposal_id: id };
        resolved.push({
          ...row,
          target_note_id: null,
          status: "accepted",
          resolved_at: nextStamp(),
        });
        return json(200, {});
      }
      const target = acceptTarget ? notes.get(acceptTarget) : undefined;
      // A reviewer who merged against a later head names it, and the check
      // moves to it, as on the real server.
      const read = typeof body?.base_snapshot_id === "string" ? body.base_snapshot_id : acceptBody;
      if (target && bodyOf(target) !== read && target.snapshot.snapshot_id !== read) {
        return conflict({ current_head_op_id: "", changed_paragraphs: [] });
      }
      const snap = body?.materialized_snapshot as
        | { snapshot_id: string; payload: string; seal_key?: number }
        | undefined;
      if (target && snap) {
        if (typeof snap.seal_key === "number" && snap.seal_key !== target.seal_key) {
          return conflict({ seal_key: target.seal_key });
        }
        if (target.seal_key > 0 && rotationOwed()) return conflict({ rotation_owed: true });
        // The accepted edit becomes the head, and an undo puts it back.
        undone.set(proposalId[1] as string, { ...target.snapshot });
        target.snapshot = {
          snapshot_id: snap.snapshot_id,
          payload: snap.payload,
          // As the real server stores an accepted head.
          op_count: 0,
          seal_key: target.seal_key,
        };
        target.updated_at = nextStamp();
      }
      return json(200, {});
    }
    if (proposalId && method === "POST" && proposalId[2] === "undo") {
      const made = typeof body?.note_id === "string" ? notes.get(body.note_id) : undefined;
      if (made?.origin?.pairing_id === acceptPairing) delete made.origin;
      const settled = resolved.findIndex((p) => p.proposal_id === proposalId[1]);
      if (settled >= 0) resolved.splice(settled, 1);
      const before = undone.get(proposalId[1] as string);
      const target = acceptTarget ? notes.get(acceptTarget) : undefined;
      if (before && target) target.snapshot = before;
      return json(200, {});
    }

    if (path === "/account/key-wraps" && method === "GET") return json(200, wraps);
    if (path === "/account/key-wraps/passphrase" && method === "PUT") {
      if (wraps.length > 0) return json(409, { code: "conflict", message: "has a door" });
      wraps.push({ method: "passphrase", ...(body as Omit<FakeWrap, "method">) });
      return new Response(null, { status: 204 });
    }
    if (path === "/account/notes" && method === "GET") {
      const all = [...notes.values()];
      const listed = url.searchParams.get("include_deleted")
        ? all
        : all.filter((n) => n.deleted_at === null);
      return json(200, listed.map(record));
    }
    if (path === "/account" && method === "GET") {
      return json(200, {
        account_id: "ACRN-TEST-0001",
        status: "active",
        paid_through_at: null,
        last_login_at: null,
        created_at: STAMP,
        shared_key_version: sharedKeyVersion,
      });
    }
    if (path === "/bridges" && method === "GET") {
      return json(
        200,
        bridges.map((b) => ({ ...b, created_at: STAMP, last_used_at: null })),
      );
    }
    if (path === "/bridges/requests" && method === "GET") {
      const fp = url.searchParams.get("fingerprint");
      return json(
        200,
        requests.filter((r) => r.fingerprint === fp && !approved.has(r.request_id)),
      );
    }
    const approveId = path.match(/^\/bridges\/requests\/([^/]+)\/approve$/)?.[1];
    if (approveId && method === "POST") {
      // In the order the real server checks them.
      const bridgeId = body?.bridge_id;
      if (typeof bridgeId !== "string" || !/^pair_[A-Za-z0-9_-]{1,59}$/.test(bridgeId)) {
        return json(400, { code: "invalid_input", message: "bridge_id is malformed" });
      }
      if (body?.shared_key_version !== sharedKeyVersion) {
        return conflict({ shared_key_version: sharedKeyVersion });
      }
      const r = requests.find((x) => x.request_id === approveId);
      if (!r || approved.has(r.request_id)) {
        return json(404, { code: "not_found", message: "no such request" });
      }
      if (bridges.some((b) => b.bridge_id === bridgeId)) return conflict(null);
      if (bridges.some((b) => b.public_key === r.public_key && b.revoked_at === null)) {
        return conflict({ already_connected: true });
      }
      approved.add(r.request_id);
      const bridge = {
        bridge_id: bridgeId,
        label: typeof body?.label === "string" ? body.label.trim() : r.label,
        public_key: r.public_key,
        fingerprint: r.fingerprint,
        shared_key_version: sharedKeyVersion,
        wrapped: body?.wrapped_shared_key as string,
        revoked_at: null,
      };
      bridges.push(bridge);
      return json(200, { ...bridge, created_at: STAMP, last_used_at: null });
    }
    const renameId = path.match(/^\/bridges\/([^/]+)$/)?.[1];
    if (renameId && method === "PATCH") {
      const b = bridges.find((x) => x.bridge_id === renameId);
      if (!b || b.revoked_at !== null)
        return json(404, { code: "not_found", message: "bridge not found" });
      const label = typeof body?.label === "string" ? body.label.trim() : "";
      if (label === "" || [...label].length > 64) {
        return json(400, {
          code: "invalid_input",
          message: "label must be 1 to 64 printable characters",
        });
      }
      b.label = label;
      return json(200, { ...b, created_at: STAMP, last_used_at: null });
    }
    const revokeId = path.match(/^\/bridges\/([^/]+)$/)?.[1];
    if (revokeId && method === "DELETE") {
      const b = bridges.find((x) => x.bridge_id === revokeId);
      if (!b || b.revoked_at !== null)
        return json(404, { code: "not_found", message: "no bridge" });
      b.revoked_at = STAMP;
      return new Response(null, { status: 204 });
    }
    if (path === "/vault-docs" && method === "GET") {
      return json(
        200,
        [...docs].map(([name, d]) => ({ name, ...d, updated_at: STAMP })),
      );
    }
    if (path === "/auth/login-params" && method === "GET") return json(200, { kdf_params: kdf });
    if (path === "/account/passphrase" && method === "POST") {
      kdf = body?.new_kdf_params as KdfParams;
      wraps.splice(0, wraps.length, {
        method: "passphrase",
        wrapped_key: body?.new_wrapped_key as string,
        kdf_params: kdf,
      });
      return json(200, { revoked_sessions: 2 });
    }
    if (path === "/billing" && method === "GET") {
      if (plan === null) return json(500, { code: "internal", message: "billing is down" });
      return json(200, {
        enabled: plan !== "no plans",
        limits: plan !== "no plans",
        plan: plan === "paid" ? "paid" : "free",
        paid_through_at: plan === "paid" ? "2027-01-01T00:00:00Z" : null,
        storage_used: 0,
        storage_limit: null,
        bridges_used: 0,
        bridge_limit: null,
        payments: [],
      });
    }
    return json(404, { code: "not_found", message: `unrouted ${method} ${path}` });
  });

  return {
    calls,
    wraps,
    notes,
    docs,
    substituteNoteId(id: string) {
      substitute = id;
    },
    /** Check the next accepts against this note's key, as the server does. */
    acceptsFor(noteId: string) {
      acceptTarget = noteId;
      const n = notes.get(noteId);
      acceptBody = n ? bodyOf(n) : "";
    },
    /** Answer at most `n` heads per request, as the size budget does. */
    capHeads(n: number) {
      headsCap = n;
    },
    /** Pretend a note exists on the account, with no sealed details. */
    seedUnsealedNote(noteId: string) {
      notes.set(noteId, {
        note_id: noteId,
        meta: null,
        meta_version: 0,
        access: "private",
        seal_key: 0,
        deleted_at: null,
        updated_at: STAMP,
        // A placeholder body: the fake holds no real ciphertext to re-seal.
        snapshot: { snapshot_id: "s", payload: "", op_count: 0, seal_key: 0 },
      });
    },
    /** Refuse a rotation that does not wrap for exactly the active bridges,
     *  or, with `false`, play a server that lists a bridge it no longer holds
     *  to that. */
    requireExactBridges(on = true) {
      exactBridges = on;
    },
    /** Make a note look like one a bridge created through an auto-accepted
     *  proposal: the server files those unconfirmed, with their origin. */
    markBridgeCreated(noteId: string) {
      const n = notes.get(noteId);
      if (n) {
        n.origin = { pairing_id: "pair_bridge" };
        n.level_confirmed = false;
      }
    },
    /** Another device changes a note: its version moves on. */
    bumpVersion(noteId: string) {
      const n = notes.get(noteId);
      if (n) n.meta_version += 1;
    },
    /** Another device rewrites a document: its version moves on. */
    bumpDoc(name: string) {
      const d = docs.get(name);
      if (d) d.version += 1;
    },
    /** A bridge asks to be approved (the server side of its request). */
    addBridgeRequest(r: {
      request_id: string;
      public_key: string;
      fingerprint: string;
      label: string;
    }) {
      requests.push(r);
    },
    bridges,
    sharedKeyVersion: () => sharedKeyVersion,
    /** A malicious server reports an older shared key version. */
    setSharedKeyVersion(v: number) {
      sharedKeyVersion = v;
    },
    /** A malicious server lists a bridge the person never approved. */
    injectBridge(public_key: string) {
      bridges.push({
        bridge_id: "pair_injected",
        label: "not yours",
        public_key,
        fingerprint: "XXXXX-XXXXX",
        shared_key_version: sharedKeyVersion,
        wrapped: "",
        revoked_at: null,
      });
    },
    /** The account's plan from now on; null makes reading it fail. */
    setPlan(next: typeof plan) {
      plan = next;
    },
    /** Proposals waiting for review. */
    waiting,
    /** Proposals settled, for History. */
    resolved,
    /** Every byte the server holds, as one string, to search for plaintext. */
    stored(): string {
      return JSON.stringify({ notes: [...notes.values()], docs: [...docs.values()] });
    },
  };
}

export type FakeServer = ReturnType<typeof installFakeServer>;

/**
 * A copy of a document at another version. The version is bound into a document, so
 * a server cannot do this: it takes the account's key. It stages what a page would
 * face from a copy that passes the version checks, as another device writing the same
 * content would, for the checks behind those.
 */
export async function reboundDoc(
  server: FakeServer,
  secret: { readonly passphrase: string; readonly accountId: string },
  name: string,
  doc: { readonly payload: string; readonly version: number },
  version: number,
): Promise<{ payload: string; version: number }> {
  const door = server.wraps[0];
  if (!door) throw new Error("the account has no door");
  const kek = await deriveKek(secret.passphrase, door.kdf_params);
  const key = unwrapContentKey(door.wrapped_key, kek, secret.accountId);
  const plain = decryptEnvelope(doc.payload, key, adForVaultDoc(name, doc.version));
  return { payload: encryptEnvelope(plain, key, adForVaultDoc(name, version)), version };
}
