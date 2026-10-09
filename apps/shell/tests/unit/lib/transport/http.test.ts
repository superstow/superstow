/**
 * The web transport against a recording fake of the server's HTTP surface.
 *
 * The component suite runs on the IPC transport, so this file is the only
 * place the web transport's own contract is pinned: what it puts on the wire,
 * what it refuses, and what it never sends.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import { createApiClient } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { KdfParams, Proposal } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import {
  adForProposal,
  deriveKek,
  encryptEnvelope,
  unwrapContentKey,
  WrongPassphraseError,
} from "@/lib/crypto";
import { createTestSessionStore } from "@/lib/session/store";
import { TransportLockedError } from "@/lib/transport";
import { createHttpTransport } from "@/lib/transport/http";
import type { Transport } from "@/lib/transport/types";
import { MissingKeyWrapError } from "@/lib/transport/web-key";

/** The client's floor: anything cheaper is refused (see the KDF test below). */
const KDF: KdfParams = {
  algorithm: "argon2id",
  v: 19,
  t: 2,
  m: 19456,
  p: 1,
  salt: "AAECAwQFBgcICQoLDA0ODw==",
};
const PASSPHRASE = "correct horse battery staple";
const ACCOUNT = "ACRN-TEST-0001";

/** Request bodies the Rust suite deserialises with unknown fields refused. */
const fixtures: {
  create_passphrase_wrap_request: Record<string, unknown> & { kdf_params: object };
  change_passphrase_request: Record<string, unknown>;
} = JSON.parse(readFileSync(resolve(process.cwd(), "../../fixtures/wire/key-wraps.json"), "utf8"));

type FakeWrap = { method: string; wrapped_key: string; kdf_params: KdfParams };

type Recorded = { method: string; path: string; body: Record<string, unknown> | undefined };

/** A just-enough server: stores the latest snapshot per note, echoes it back
 *  the way the real one does (`payload` in, `ciphertext` out). */
function installFakeServer() {
  const calls: Recorded[] = [];
  const snapshots = new Map<string, { snapshot_id: string; payload: string; op_count: number }>();
  let substitute: string | null = null;
  const wraps: FakeWrap[] = [];
  let kdf: KdfParams = KDF;

  const json = (status: number, value: unknown) =>
    new Response(value === undefined ? null : JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });

  const snapshotResponse = (noteId: string) => {
    const snap = snapshots.get(noteId);
    if (!snap) return json(404, { code: "not_found", message: "no note" });
    return json(200, {
      note_id: substitute ?? noteId,
      snapshot_id: snap.snapshot_id,
      ciphertext: snap.payload,
      nonce: "",
      associated_data: "",
      op_count: snap.op_count,
      created_at: "2026-10-08T00:00:00Z",
    });
  };

  const meta = (noteId: string) => ({
    note_id: noteId,
    type: "capture",
    path: null,
    frontmatter: {},
    structure: null,
    created_at: "2026-10-08T00:00:00Z",
    updated_at: "2026-10-08T00:00:00Z",
    deleted_at: null,
  });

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
      const snap = body?.initial_snapshot as Record<string, unknown>;
      snapshots.set(noteId, {
        snapshot_id: (snap.snapshot_id as string) ?? "server-minted",
        payload: (snap.payload as string) ?? "",
        op_count: 0,
      });
      return json(201, meta(noteId));
    }
    const metadataId = path.match(/^\/notes\/([^/]+)\/metadata$/)?.[1];
    if (metadataId && method === "PATCH") return json(200, meta(metadataId));

    const noteId = path.match(/^\/notes\/([^/]+)$/)?.[1];
    if (noteId && method === "GET") return snapshotResponse(noteId);
    if (noteId && method === "PATCH") {
      const snap = body?.snapshot as Record<string, unknown>;
      snapshots.set(noteId, {
        snapshot_id: snap.snapshot_id as string,
        payload: snap.payload as string,
        op_count: (snap.op_count as number) + 1,
      });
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
      return json(200, [...snapshots.keys()].map(meta));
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
    substituteNoteId(id: string) {
      substitute = id;
    },
    /** Pretend notes exist on the account. */
    seedNote(noteId: string) {
      snapshots.set(noteId, { snapshot_id: "s", payload: "x", op_count: 0 });
    },
  };
}

function makeTransport(): Transport {
  const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
  // A draft backend is never touched here; any value satisfies the factory.
  return createHttpTransport({ api, draftBackend: {} as never });
}

function proposal(overrides: Partial<Proposal>, body: string, key: Uint8Array) {
  const base = {
    proposal_id: "prop_1",
    target_note_id: null,
    pairing_id: "pair_1",
    nonce: "",
    associated_data: "",
    status: "pending",
    created_at: "2026-10-08T00:00:00Z",
    resolved_at: null,
    resolution_reason_ciphertext: null,
    ...overrides,
  };
  return {
    ...base,
    body_ciphertext: encryptEnvelope(
      new TextEncoder().encode(body),
      key,
      adForProposal(base.proposal_id, base.pairing_id),
    ),
  } as unknown as Proposal;
}

describe("HttpTransport", () => {
  let server: ReturnType<typeof installFakeServer>;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer();
    transport = makeTransport();
    await transport.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
  });

  /** The content key the transport holds, recovered the way a second device
   *  would: from the door the server stores. */
  async function contentKeyFromServer(passphrase = PASSPHRASE): Promise<Uint8Array> {
    const door = server.wraps[0];
    if (!door) throw new Error("the account has no door");
    const kek = await deriveKek(passphrase, door.kdf_params);
    return unwrapContentKey(door.wrapped_key, kek, ACCOUNT);
  }

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  it("sends sealed bodies as `payload`, never as plaintext or `ciphertext`", async () => {
    const meta = await transport.notes.createNote({ type: "capture", body: "a secret thought" });
    const read = await transport.notes.readBody(meta.note_id);
    await transport.notes.patchBody(meta.note_id, {
      body: "a second secret",
      previousSnapshotId: read.snapshotId,
      opCount: read.opCount,
    });

    const create = server.calls.find((c) => c.method === "POST" && c.path === "/notes");
    const patch = server.calls.find(
      (c) => c.method === "PATCH" && c.path === `/notes/${meta.note_id}`,
    );
    const createSnap = create?.body?.initial_snapshot as Record<string, unknown>;
    const patchSnap = patch?.body?.snapshot as Record<string, unknown>;

    // The server ignores unknown fields, so `ciphertext` here would store an
    // empty note without an error. This is the regression that would hide.
    expect(createSnap).not.toHaveProperty("ciphertext");
    expect(patchSnap).not.toHaveProperty("ciphertext");
    expect(typeof createSnap.payload).toBe("string");
    expect(typeof patchSnap.payload).toBe("string");

    const wire = JSON.stringify(server.calls.map((c) => c.body));
    expect(wire).not.toContain("secret");
  });

  it("omits `payload` for a placeholder rather than sending an empty one", async () => {
    await transport.notes.createNote({ type: "note-type", body: null });
    const create = server.calls.find((c) => c.method === "POST" && c.path === "/notes");
    const snap = create?.body?.initial_snapshot as Record<string, unknown>;
    // The engine rejects "" (a seal that produced nothing); absent means placeholder.
    expect(snap).not.toHaveProperty("payload");
    expect(snap).not.toHaveProperty("snapshot_id");
  });

  it("refuses key-derivation parameters weaker than its floor", async () => {
    // A server that served these would get a passphrase hash it could crack
    // offline, and from the passphrase derive the KEK that opens the key.
    const door = server.wraps[0];
    if (!door) throw new Error("the account has no door");
    const original = door.kdf_params;
    for (const weak of [
      { ...KDF, m: 8 },
      { ...KDF, t: 1 },
      { ...KDF, salt: "AAEC" },
      { ...KDF, algorithm: "argon2i" } as unknown as KdfParams,
    ]) {
      const fresh = makeTransport();
      door.kdf_params = weak;
      await expect(
        fresh.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF }),
      ).rejects.toThrow(/weak key-derivation parameters/);
      expect(fresh.isUnlocked()).toBe(false);
    }
    door.kdf_params = original;
  });

  it("gives a new account a random key and a door, never the passphrase-derived key", async () => {
    expect(server.wraps).toHaveLength(1);
    const put = server.calls.find((c) => c.path === "/account/key-wraps/passphrase");
    expect(put?.method).toBe("PUT");
    const key = await contentKeyFromServer();
    const kek = await deriveKek(PASSPHRASE, KDF);
    expect(Array.from(key)).not.toEqual(Array.from(kek));
    // The wrap holds no plaintext key bytes.
    expect(JSON.stringify(put?.body)).not.toContain(btoa(String.fromCharCode(...key)));
  });

  it("opens the same key on a second device with the passphrase alone", async () => {
    const meta = await transport.notes.createNote({ type: "capture", body: "from device one" });
    const second = makeTransport();
    await second.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
    expect((await second.notes.readBody(meta.note_id)).body).toBe("from device one");
    // The second unlock opened the existing door; it did not make another.
    expect(server.calls.filter((c) => c.path === "/account/key-wraps/passphrase")).toHaveLength(1);
    second.lock();
  });

  it("reports a wrong passphrase as such and stays locked", async () => {
    const fresh = makeTransport();
    await expect(
      fresh.unlock({ passphrase: "not the passphrase", accountId: ACCOUNT, kdfParams: KDF }),
    ).rejects.toThrow(WrongPassphraseError);
    expect(fresh.isUnlocked()).toBe(false);
  });

  it("refuses to mint a fresh key for an account that has notes but no door", async () => {
    server.wraps.splice(0);
    server.seedNote("note_existing");
    const fresh = makeTransport();
    const puts = () => server.calls.filter((c) => c.method === "PUT").length;
    const before = puts();
    await expect(
      fresh.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF }),
    ).rejects.toThrow(MissingKeyWrapError);
    expect(puts()).toBe(before);
    expect(fresh.isUnlocked()).toBe(false);
  });

  it("changes the passphrase by re-wrapping the same key", async () => {
    const meta = await transport.notes.createNote({ type: "capture", body: "survives" });
    const before = await contentKeyFromServer();
    const result = await transport.changePassphrase({
      current: PASSPHRASE,
      next: "a brand new passphrase",
    });
    expect(result.revokedSessions).toBe(2);

    const change = server.calls.find((c) => c.path === "/account/passphrase");
    expect(Object.keys(change?.body ?? {}).sort()).toEqual(
      Object.keys(fixtures.change_passphrase_request).sort(),
    );
    expect(change?.body?.current_passphrase_hash).not.toBe(change?.body?.new_passphrase_hash);
    expect((change?.body?.new_kdf_params as KdfParams).salt).not.toBe(KDF.salt);
    // Neither passphrase travels; only hashes and a sealed wrap do.
    expect(JSON.stringify(change?.body)).not.toContain(PASSPHRASE);
    expect(JSON.stringify(change?.body)).not.toContain("a brand new passphrase");

    // The new door opens to the very same key, and the old passphrase no
    // longer opens it.
    const after = await contentKeyFromServer("a brand new passphrase");
    expect(Array.from(after)).toEqual(Array.from(before));
    await expect(contentKeyFromServer()).rejects.toThrow(WrongPassphraseError);

    const second = makeTransport();
    await second.unlock({
      passphrase: "a brand new passphrase",
      accountId: ACCOUNT,
      kdfParams: server.wraps[0]?.kdf_params ?? KDF,
    });
    expect((await second.notes.readBody(meta.note_id)).body).toBe("survives");
    second.lock();
  });

  it("aborts a passphrase change if the vault locks mid-way, rather than wrapping a zeroed key", async () => {
    const doorBefore = server.wraps[0]?.wrapped_key;
    const pending = transport.changePassphrase({
      current: PASSPHRASE,
      next: "a brand new passphrase",
    });
    // The idle lock or "Lock vault" landing while Argon2id runs.
    transport.lock();
    await expect(pending).rejects.toThrow(TransportLockedError);
    expect(server.calls.some((c) => c.path === "/account/passphrase")).toBe(false);
    expect(server.wraps[0]?.wrapped_key).toBe(doorBefore);
  });

  it("sends exactly the fields the server expects for a first door", () => {
    const put = server.calls.find((c) => c.path === "/account/key-wraps/passphrase");
    expect(Object.keys(put?.body ?? {}).sort()).toEqual(
      Object.keys(fixtures.create_passphrase_wrap_request).sort(),
    );
    expect(Object.keys((put?.body?.kdf_params as object) ?? {}).sort()).toEqual(
      Object.keys(fixtures.create_passphrase_wrap_request.kdf_params).sort(),
    );
  });

  it("round-trips what it sealed", async () => {
    const meta = await transport.notes.createNote({ type: "capture", body: "round trip" });
    const read = await transport.notes.readBody(meta.note_id);
    expect(read.body).toBe("round trip");
  });

  it("never sends a note's structure to the server", async () => {
    await transport.notes.updateMetadata("note_x", {
      structure: {
        sections: [
          {
            id: "s1",
            heading: "Private heading",
            paragraphs: [{ id: "p1", content_hash: "the paragraph itself" }],
          },
        ],
      },
      path: "inbox/thought",
    });

    const call = server.calls.find((c) => c.path === "/notes/note_x/metadata");
    expect(call?.body).toEqual({ path: "inbox/thought" });
    expect(JSON.stringify(call?.body)).not.toContain("paragraph itself");
  });

  it("rejects a server that answers with a different note", async () => {
    const meta = await transport.notes.createNote({ type: "capture", body: "mine" });
    server.substituteNoteId("note_someone_else");
    await expect(transport.notes.readBody(meta.note_id)).rejects.toBeInstanceOf(ApiErrorResponse);
  });

  it("refuses to read or write while locked", async () => {
    transport.lock();
    expect(transport.isUnlocked()).toBe(false);
    await expect(transport.notes.createNote({ type: "capture", body: "x" })).rejects.toBeInstanceOf(
      TransportLockedError,
    );
    await expect(transport.notes.readBody("note_x")).rejects.toBeInstanceOf(TransportLockedError);
  });

  it("cannot unlock without the account's KDF parameters", async () => {
    const fresh = makeTransport();
    await expect(fresh.unlock({ passphrase: PASSPHRASE })).rejects.toThrow(/KDF parameters/);
    await expect(fresh.unlock({ passphrase: PASSPHRASE, kdfParams: KDF })).rejects.toThrow(
      /account id/,
    );
    expect(fresh.isUnlocked()).toBe(false);
  });

  it("refuses what only the desktop can do, rather than faking it", async () => {
    const before = server.calls.length;
    await expect(transport.pairings.create({ label: "agent" })).rejects.toThrow(/web app/);
    await expect(transport.pairings.remint("pair_1", null)).rejects.toThrow(/web app/);
    await expect(transport.vaultLocation.root()).rejects.toThrow(/web app/);
    await expect(transport.pairings.revoke("pair_1")).rejects.toThrow(/web app/);
    // Listing answers "none": the server holds no pairings to list.
    await expect(transport.pairings.list()).resolves.toEqual([]);
    // None of those reached the network: a refusal is local.
    expect(server.calls).toHaveLength(before);
  });

  it("accepts a new-note proposal with the reviewer's type, path and frontmatter", async () => {
    // The proposal is sealed under the same key the transport derived.
    const key = await contentKeyFromServer();
    const p = proposal({ type: "mystery", path: "agent/guess" }, "agent wrote this", key);
    const item = { proposal: p, body: "agent wrote this" } as unknown as DecryptedProposal;

    const noteId = await transport.proposals.accept(item, {
      type: "reference",
      path: "reviewed/home",
      frontmatter: { tags: ["kept"] },
    });

    const create = server.calls.find((c) => c.method === "POST" && c.path === "/notes");
    expect(create?.body?.type).toBe("reference");
    const metaPatch = server.calls.find((c) => c.path === `/notes/${noteId}/metadata`);
    expect(metaPatch?.body).toEqual({ frontmatter: { tags: ["kept"] }, path: "reviewed/home" });
    expect(server.calls.some((c) => c.path === "/proposals/prop_1/accept")).toBe(true);
    expect(JSON.stringify(server.calls.map((c) => c.body))).not.toContain("agent wrote this");
    key.fill(0);
  });

  it("accepts an edit with a sealed `payload` head snapshot", async () => {
    const key = await contentKeyFromServer();
    const p = proposal({ target_note_id: "note_target" }, "edited body", key);
    const item = { proposal: p, body: "edited body" } as unknown as DecryptedProposal;

    await transport.proposals.accept(item);

    const accept = server.calls.find((c) => c.path === "/proposals/prop_1/accept");
    const materialized = accept?.body?.materialized_snapshot as Record<string, unknown>;
    expect(materialized).not.toHaveProperty("ciphertext");
    expect(typeof materialized.payload).toBe("string");
    expect(JSON.stringify(accept?.body)).not.toContain("edited body");
    key.fill(0);
  });
});
