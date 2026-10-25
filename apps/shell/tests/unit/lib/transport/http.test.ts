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
  adForProposalMeta,
  deriveKek,
  encryptEnvelope,
  sharedKeyFor,
  unwrapContentKey,
  WrongPassphraseError,
} from "@/lib/crypto";
import { createTestSessionStore } from "@/lib/session/store";
import { TransportLockedError } from "@/lib/transport";
import { createHttpTransport } from "@/lib/transport/http";
import type { Transport } from "@/lib/transport/types";
import { MissingKeyWrapError } from "@/lib/transport/web-key";
import { type FakeServer, installFakeServer } from "./fake-server";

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
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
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

  it("downloads the notes and vault documents once when many surfaces list at once", async () => {
    // Unlock mounts several notes lists, the folder tree and the access check
    // together; each used to be its own full download of a large vault.
    await transport.notes.list();
    await new Promise((r) => setTimeout(r, 0)); // let the access check settle
    const before = server.calls.length;
    await Promise.all([
      ...Array.from({ length: 6 }, () => transport.notes.list({ include_deleted: true })),
      transport.folders.dirs.list(),
    ]);
    const made = server.calls.slice(before).map((c) => `${c.method} ${c.path.split("?")[0]}`);
    expect(made.filter((c) => c === "GET /account/notes")).toHaveLength(1);
    // The documents: one read for the folder tree, at most one more for the
    // access check that starts once the notes have landed.
    expect(made.filter((c) => c === "GET /vault-docs").length).toBeLessThanOrEqual(2);
  });

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  it("sends sealed bodies as `payload`, never as plaintext or `ciphertext`", async () => {
    const meta = await transport.notes.createNote({ body: "a secret thought" });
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
    await transport.notes.createNote({ body: null });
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
    const meta = await transport.notes.createNote({ body: "from device one" });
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
    server.seedLegacyNote("note_existing");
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
    const meta = await transport.notes.createNote({ body: "survives" });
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
    const meta = await transport.notes.createNote({ body: "round trip" });
    const read = await transport.notes.readBody(meta.note_id);
    expect(read.body).toBe("round trip");
  });

  it("seals a note's structure with its path, never sending either readable", async () => {
    const meta = await transport.notes.createNote({ body: "x", path: "inbox/draft" });
    const updated = await transport.notes.updateMetadata(meta.note_id, {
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
    expect(updated.path).toBe("inbox/thought");
    expect(updated.structure?.sections[0]?.heading).toBe("Private heading");

    const wire = JSON.stringify(server.calls.map((c) => c.body));
    for (const secret of ["paragraph itself", "Private heading", "inbox", "thought", "draft"]) {
      expect(wire).not.toContain(secret);
      expect(server.stored()).not.toContain(secret);
    }
  });

  it("rejects a server that answers with a different note", async () => {
    const meta = await transport.notes.createNote({ body: "mine" });
    server.substituteNoteId("note_someone_else");
    await expect(transport.notes.readBody(meta.note_id)).rejects.toBeInstanceOf(ApiErrorResponse);
  });

  it("refuses to read or write while locked", async () => {
    transport.lock();
    expect(transport.isUnlocked()).toBe(false);
    await expect(transport.notes.createNote({ body: "x" })).rejects.toBeInstanceOf(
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
    // None of those reached the network: a refusal is local.
    expect(server.calls).toHaveLength(before);
    // Listing answers with the bridges, the web app's agents.
    await expect(transport.pairings.list()).resolves.toEqual([]);
  });

  it("accepts a new-note proposal with the reviewer's path and frontmatter", async () => {
    // The proposal is sealed under the same key the transport derived.
    const key = await contentKeyFromServer();
    const p = proposal({ path: "agent/guess" }, "agent wrote this", key);
    const item = { proposal: p, body: "agent wrote this" } as unknown as DecryptedProposal;

    const noteId = await transport.proposals.accept(item, {
      path: "reviewed/home",
      frontmatter: { tags: ["kept"] },
    });

    const create = server.calls.find((c) => c.method === "POST" && c.path === "/notes");
    expect(create?.body).not.toHaveProperty("type");
    expect(create?.body).not.toHaveProperty("path");
    expect(typeof create?.body?.meta).toBe("string");
    expect(server.calls.some((c) => c.path === "/proposals/prop_1/accept")).toBe(true);
    const wire = JSON.stringify(server.calls.map((c) => c.body));
    for (const secret of ["agent wrote this", "reviewed/home", "kept"]) {
      expect(wire).not.toContain(secret);
    }
    const listed = (await transport.notes.list()).find((n) => n.note_id === noteId);
    expect(listed?.path).toBe("reviewed/home");
    expect(listed?.frontmatter).toEqual({ tags: ["kept"] });
    key.fill(0);
  });

  it("accepts an edit with a sealed `payload` head snapshot", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before" });
    const p = proposal({ target_note_id: target.note_id }, "edited body", key);
    const item = { proposal: p, body: "edited body" } as unknown as DecryptedProposal;

    await transport.proposals.accept(item);

    const accept = server.calls.find((c) => c.path === "/proposals/prop_1/accept");
    const materialized = accept?.body?.materialized_snapshot as Record<string, unknown>;
    expect(materialized).not.toHaveProperty("ciphertext");
    expect(typeof materialized.payload).toBe("string");
    // Sealed under the key the target's head is under, and says so.
    expect(materialized.seal_key).toBe(0);
    expect(JSON.stringify(accept?.body)).not.toContain("edited body");
    key.fill(0);
  });

  it("will not open a bridge proposal the server pointed at another note", async () => {
    const shared = sharedKeyFor(await contentKeyFromServer(), 1);
    const enc = new TextEncoder();
    const make = (sealedTarget: string, servedTarget: string) =>
      ({
        proposal_id: "prop_t",
        target_note_id: servedTarget,
        base_snapshot_id: "snap_1",
        pairing_id: "pair_b",
        status: "pending",
        created_at: "",
        resolved_at: null,
        resolution_reason_ciphertext: null,
        nonce: "",
        associated_data: "",
        seal_key: 1,
        body_ciphertext: encryptEnvelope(
          enc.encode("agent body"),
          shared,
          adForProposal("prop_t", "pair_b"),
        ),
        meta: encryptEnvelope(
          enc.encode(
            JSON.stringify({ v: 1, path: "work/a", target: sealedTarget, base: "snap_1" }),
          ),
          shared,
          adForProposalMeta("prop_t"),
        ),
      }) as unknown as Proposal;

    await expect(transport.proposals.readBody(make("note_a", "note_a"))).resolves.toEqual({
      body: "agent body",
    });
    await expect(transport.proposals.readBody(make("note_a", "note_private"))).resolves.toEqual({
      decryptError: "ad_mismatch",
    });
  });
});
