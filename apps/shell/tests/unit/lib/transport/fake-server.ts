/**
 * A just-enough fake of the server's HTTP surface for the web transport tests.
 *
 * It keeps what the real server keeps and nothing more: sealed bytes, version
 * counters, access levels, timestamps. Batches are all-or-nothing with the same
 * version rules as `remstow_db::sealed`, so a transport that plans against a
 * stale read gets the same 409 the real server would give it.
 */

import { vi } from "vitest";
import type { Access, KdfParams } from "@/lib/api/types";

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
  deleted_at: string | null;
  updated_at: string;
  snapshot: { snapshot_id: string; payload: string; op_count: number };
  /** Plaintext from before sealing, for the legacy upgrade. */
  legacy?: { path: string | null; frontmatter: Record<string, unknown> };
};

type FakeDoc = { payload: string; version: number };

const STAMP = "2026-10-10T00:00:00Z";

export function installFakeServer(initialKdf: KdfParams) {
  const calls: Recorded[] = [];
  const notes = new Map<string, FakeNote>();
  const docs = new Map<string, FakeDoc>();
  let legacyFolders: Array<{ folder_path: string; deleted_at: string | null }> = [];
  let legacyRules: Array<{ folder_path: string; access: Access; kind: string }> = [];
  let substitute: string | null = null;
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
    created_at: STAMP,
    updated_at: n.updated_at,
    deleted_at: n.deleted_at,
  });

  const snapshotResponse = (noteId: string) => {
    const n = notes.get(noteId);
    if (!n) return json(404, { code: "not_found", message: "no note" });
    return json(200, {
      note_id: substitute ?? noteId,
      snapshot_id: n.snapshot.snapshot_id,
      ciphertext: n.snapshot.payload,
      nonce: "",
      associated_data: "",
      op_count: n.snapshot.op_count,
      created_at: STAMP,
    });
  };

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
        c.meta !== undefined || c.access !== undefined || c.trashed !== undefined;
      if (c.purge && changes_something) return invalid("a purge cannot also change the note");
      if (!c.purge && !changes_something) return invalid("the change changes nothing");
    }
    const staleNotes = changes
      .filter((c) => notes.get(c.note_id as string)?.meta_version !== c.expected_version)
      .map((c) => c.note_id);
    const staleDocs = [...checks, ...writes]
      .filter((d) => (docs.get(d.name as string)?.version ?? 0) !== d.expected_version)
      .map((d) => d.name);
    if (staleNotes.length > 0 || staleDocs.length > 0) {
      return conflict({ notes: staleNotes, docs: staleDocs });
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
      if (typeof c.meta === "string") {
        n.meta = c.meta;
        delete n.legacy;
      }
      if (typeof c.access === "string") n.access = c.access as Access;
      if (c.trashed === true) n.deleted_at ??= now;
      if (c.trashed === false) n.deleted_at = null;
      n.meta_version += 1;
      n.updated_at = now;
      out.notes.push({ note_id: id, meta_version: n.meta_version });
    }
    for (const d of writes) {
      const version = (docs.get(d.name as string)?.version ?? 0) + 1;
      docs.set(d.name as string, { payload: d.payload as string, version });
      out.docs.push({ name: d.name, version });
    }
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
      const rulesVersion = body?.rules_version;
      if (rulesVersion !== undefined && (docs.get("access_rules")?.version ?? 0) !== rulesVersion) {
        return conflict({ docs: ["access_rules"] });
      }
      const snap = body?.initial_snapshot as Record<string, unknown>;
      const meta = (body?.meta as string | undefined) ?? null;
      const access = (body?.access as Access | undefined) ?? "private";
      const n: FakeNote = {
        note_id: noteId,
        meta,
        meta_version: meta !== null || body?.access ? 1 : 0,
        access,
        deleted_at: null,
        updated_at: nextStamp(),
        snapshot: {
          snapshot_id: (snap.snapshot_id as string) ?? "server-minted",
          payload: (snap.payload as string) ?? "",
          op_count: 0,
        },
      };
      notes.set(noteId, n);
      return json(201, record(n));
    }
    if (method === "POST" && path === "/notes/batch") return applyBatch(body ?? {});

    const noteId = path.match(/^\/notes\/([^/]+)$/)?.[1];
    if (noteId && method === "GET") return snapshotResponse(noteId);
    if (noteId && method === "PATCH") {
      const n = notes.get(noteId);
      if (!n) return json(404, { code: "not_found", message: "no note" });
      const snap = body?.snapshot as Record<string, unknown>;
      n.snapshot = {
        snapshot_id: snap.snapshot_id as string,
        payload: snap.payload as string,
        op_count: (snap.op_count as number) + 1,
      };
      n.updated_at = nextStamp();
      return snapshotResponse(noteId);
    }

    if (/^\/proposals\/[^/]+\/accept$/.test(path) && method === "POST") return json(200, {});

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
    if (path === "/vault-docs" && method === "GET") {
      return json(
        200,
        [...docs].map(([name, d]) => ({ name, ...d, updated_at: STAMP })),
      );
    }
    if (path === "/account/legacy-metadata" && method === "GET") {
      return json(200, {
        notes: [...notes.values()]
          .filter((n) => n.legacy)
          .map((n) => ({ note_id: n.note_id, ...n.legacy, structure: null })),
        folders: legacyFolders,
        rules: legacyRules,
      });
    }
    if (path === "/account/legacy-metadata" && method === "DELETE") {
      if ([...notes.values()].some((n) => n.legacy)) return conflict(null);
      legacyFolders = [];
      legacyRules = [];
      return new Response(null, { status: 204 });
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
    /** Pretend a note exists on the account, written before sealing. */
    seedLegacyNote(noteId: string, legacy: FakeNote["legacy"] = { path: null, frontmatter: {} }) {
      notes.set(noteId, {
        note_id: noteId,
        meta: null,
        meta_version: 0,
        access: "private",
        deleted_at: null,
        updated_at: STAMP,
        snapshot: { snapshot_id: "s", payload: "x", op_count: 0 },
        legacy,
      });
    },
    seedLegacyDocs(folders: typeof legacyFolders, rules: typeof legacyRules) {
      legacyFolders = folders;
      legacyRules = rules;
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
    /** Every byte the server holds, as one string, to search for plaintext. */
    stored(): string {
      return JSON.stringify({ notes: [...notes.values()], docs: [...docs.values()] });
    },
  };
}

export type FakeServer = ReturnType<typeof installFakeServer>;
