/**
 * The web transport against a recording fake of the server's HTTP surface.
 *
 * The component suites run on an in-memory fake transport, so this file is the
 * only place the web transport's own contract is pinned: what it puts on the wire,
 * what it refuses, and what it never sends.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { KdfParams, Proposal } from "@/lib/api/types";
import {
  adForNoteMeta,
  adForOpUnderProposal,
  adForProposal,
  adForProposalMeta,
  adForSnapshot,
  decryptEnvelope,
  deriveKek,
  encryptEnvelope,
  sharedKeyFor,
  WrongPassphraseError,
} from "@/lib/crypto";
import type { DecryptedProposal } from "@/lib/proposals/proposal-data";
import { TransportLockedError } from "@/lib/transport";
import { EnvelopeError } from "@/lib/transport/errors";
import type { Transport } from "@/lib/transport/types";
import { MissingKeyWrapError } from "@/lib/transport/web-key";
import { type FakeServer, installFakeServer } from "./fake-server";
import {
  TEST_ACCOUNT as ACCOUNT,
  contentKey,
  intercept,
  TEST_KDF as KDF,
  makeHttpTransport as makeTransport,
  TEST_PASSPHRASE as PASSPHRASE,
  unlockedHttpTransport,
} from "./harness";

/** Request bodies the Rust suite deserialises with unknown fields refused. */
const fixtures: {
  create_passphrase_wrap_request: Record<string, unknown> & { kdf_params: object };
  change_passphrase_request: Record<string, unknown>;
} = JSON.parse(readFileSync(resolve(process.cwd(), "../../fixtures/wire/key-wraps.json"), "utf8"));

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
    transport = await unlockedHttpTransport();
  });

  /** The content key the transport holds, recovered the way a second device
   *  would: from the door the server stores. */
  const contentKeyFromServer = (passphrase = PASSPHRASE): Promise<Uint8Array> =>
    contentKey(server, { passphrase, accountId: ACCOUNT });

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
    server.seedUnsealedNote("note_existing");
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

  /** An outline of a note's sections, as earlier versions sealed one with its path. */
  const OUTLINE = {
    sections: [
      { id: "s1", heading: "Plan", paragraphs: [{ id: "p1", content_hash: "the paragraph" }] },
    ],
  };

  it.each([
    ["a note sealed with no outline", null],
    ["a note an earlier version sealed with an outline", OUTLINE],
  ])("opens %s, saves its text as one write, and seals no outline on a rename", async (_, outline) => {
    const frontmatter = { status: "open" };
    const note = await transport.notes.createNote({ body: "x", path: "inbox/draft", frontmatter });
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("the fake server lost the note");
    const key = await contentKeyFromServer();
    const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    if (outline) {
      const record = { v: 1, path: "inbox/draft", frontmatter, structure: outline };
      row.meta = encryptEnvelope(encode(record), key, adForNoteMeta(note.note_id));
    }
    const listed = (await transport.notes.list()).find((n) => n.note_id === note.note_id);
    expect(listed?.path).toBe("inbox/draft");

    const head = await transport.notes.readBody(note.note_id, { fresh: true });
    const sealed = row.meta;
    const before = server.calls.length;
    await transport.notes.patchBody(note.note_id, {
      body: "x edited",
      previousSnapshotId: head.snapshotId,
      opCount: head.opCount,
    });

    const writes = server.calls.slice(before).filter((c) => c.method !== "GET");
    expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual([`PATCH /notes/${note.note_id}`]);
    expect(writes[0]?.body).not.toHaveProperty("meta");
    expect(row.meta).toBe(sealed);
    const record = () =>
      JSON.parse(
        new TextDecoder().decode(decryptEnvelope(row.meta ?? "", key, adForNoteMeta(note.note_id))),
      );
    expect(record()).toHaveProperty("structure", outline);
    expect((await transport.notes.readBody(note.note_id, { fresh: true })).body).toBe("x edited");

    // Its next seal drops an old outline, a copy of text that may since be gone,
    // and keeps the key, which the bridge refuses a record without.
    await transport.notes.updateMetadata(note.note_id, { path: "inbox/thought" });
    expect(record()).toEqual({ v: 1, path: "inbox/thought", frontmatter, structure: null });
  });

  it("rejects a server that answers with a different note", async () => {
    const meta = await transport.notes.createNote({ body: "mine" });
    server.substituteNoteId("note_someone_else");
    await expect(transport.notes.readBody(meta.note_id)).rejects.toBeInstanceOf(ApiErrorResponse);
  });

  it("decrypt failures are the transport's EnvelopeError", async () => {
    const meta = await transport.notes.createNote({ body: "mine" });
    const stored = server.notes.get(meta.note_id);
    if (!stored) throw new Error("the fake server lost the note");
    const { snapshot_id: snapshotId } = stored.snapshot;
    stored.snapshot.payload = encryptEnvelope(
      new TextEncoder().encode("sealed elsewhere"),
      new Uint8Array(32).fill(9),
      adForSnapshot(meta.note_id, snapshotId),
    );

    const err = await transport.notes.readBody(meta.note_id, { fresh: true }).catch((e) => e);
    expect(err).toBeInstanceOf(EnvelopeError);
    expect(["decrypt_failed", "ad_mismatch"]).toContain((err as EnvelopeError).code);
  });

  it("mints note ids in the bridge's shape", async () => {
    const meta = await transport.notes.createNote({ body: "x" });
    expect(meta.note_id).toMatch(/^note_[0-9A-HJKMNP-TV-Z]{16}$/);
  });

  it("a body does not open under a note id that absorbs part of its snapshot id", async () => {
    const x = await transport.notes.createNote({ body: "secret body of X" });
    const stored = server.notes.get(x.note_id);
    if (!stored) throw new Error("the fake server lost the note");
    const { snapshot_id: snapshotId } = stored.snapshot;
    // The same bytes split one way further along: under the old AD the two ids
    // were joined with no lengths, so this pair authenticated as X's.
    const phantom = `${x.note_id}${snapshotId.slice(0, 8)}`;
    server.notes.set(phantom, {
      ...stored,
      note_id: phantom,
      meta: null,
      snapshot: { ...stored.snapshot, snapshot_id: snapshotId.slice(8) },
    });

    await expect(transport.notes.readBody(phantom, { fresh: true })).rejects.toBeInstanceOf(
      EnvelopeError,
    );
  });

  it("seals local prefs under the content key, and not at all while locked", () => {
    const sealed = transport.localPrefs.seal("Legal/Divorce");
    expect(sealed).not.toBeNull();
    expect(transport.localPrefs.open(sealed as string)).toBe("Legal/Divorce");

    transport.lock();
    expect(transport.localPrefs.seal("Legal/Divorce")).toBeNull();
    expect(transport.localPrefs.open(sealed as string)).toBeNull();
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
    // @ts-expect-error: a caller the types would refuse, refused at run time too.
    await expect(fresh.unlock({ passphrase: PASSPHRASE })).rejects.toThrow(/KDF parameters/);
    // @ts-expect-error: as above.
    await expect(fresh.unlock({ passphrase: PASSPHRASE, kdfParams: KDF })).rejects.toThrow(
      /account id/,
    );
    expect(fresh.isUnlocked()).toBe(false);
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

  it("names the note a new-note accept made, so the server records the agent as its origin", async () => {
    const key = await contentKeyFromServer();
    const item = {
      proposal: proposal({}, "agent wrote this", key),
      body: "agent wrote this",
    } as unknown as DecryptedProposal;

    const noteId = await transport.proposals.accept(item);

    const accept = server.calls.find((c) => c.path === "/proposals/prop_1/accept");
    expect(accept?.body).toEqual({ note_id: noteId });
    // Listed straight after, as the review queue's refresh does: no reload.
    const listed = (await transport.notes.list()).find((n) => n.note_id === noteId);
    expect(listed?.origin).toEqual({ pairing_id: "pair_1" });
    key.fill(0);
  });

  // The note a new note's accept made goes with an undo, unless it changed
  // after the accept: then it stays, without the agent as its origin, and the
  // undo says where it is.
  it.each([
    { name: "untouched", edited: false },
    { name: "edited after the accept", edited: true },
  ])("an undo of a new note's accept takes its note back ($name)", async ({ edited }) => {
    const key = await contentKeyFromServer();
    const item = {
      proposal: proposal({ path: "inbox/made" }, "agent wrote this", key),
      body: "agent wrote this",
    } as unknown as DecryptedProposal;
    const noteId = await transport.proposals.accept(item);
    if (edited) {
      const head = await transport.notes.readBody(noteId);
      await transport.notes.patchBody(noteId, {
        body: "the person's words",
        opCount: head.opCount + 1,
        previousSnapshotId: head.snapshotId,
      });
    }

    const left = await transport.proposals.undo("prop_1");

    const undo = server.calls.find((c) => c.path === "/proposals/prop_1/undo");
    expect(undo?.body).toEqual({ note_id: noteId });
    const listed = (await transport.notes.list()).find((n) => n.note_id === noteId);
    if (edited) {
      expect(left).toEqual({ kind: "kept", noteId, path: "inbox/made" });
      expect(listed?.origin).toBeUndefined();
    } else {
      expect(left).toBeNull();
      expect(listed).toBeUndefined();
      // Reopened, it can be accepted again.
      expect(await transport.proposals.accept(item)).toBe(noteId);
    }
    key.fill(0);
  });

  // The server answers not_found for a proposal it has deleted, and also for a
  // note an accept names. Only the first is said to be a proposal that is gone.
  it.each([
    { act: "undo", on: "new note", waiting: false, says: /no longer kept/ },
    { act: "accept", on: "edit", waiting: false, says: /no longer there/ },
    { act: "accept", on: "new note", waiting: false, says: /no longer there/ },
    { act: "dismiss", on: "new note", waiting: false, says: /no longer there/ },
    { act: "accept", on: "edit", waiting: true, says: null },
    { act: "accept", on: "new note", waiting: true, says: null },
  ] as const)("$act of $on answered not_found, still waiting: $waiting", async (c) => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before" });
    const p = proposal(c.on === "edit" ? { target_note_id: target.note_id } : {}, "after", key);
    if (c.waiting) server.waiting.push(p as never);
    // The fake server's own fetch: a second spy would wrap itself.
    const fetchSpy = vi.mocked(globalThis.fetch);
    const real = fetchSpy.getMockImplementation() as typeof fetch;
    fetchSpy.mockImplementation(async (input, init) =>
      /\/proposals\/prop_1(\/\w+)?$/.test(String(input))
        ? new Response(JSON.stringify({ code: "not_found", message: "not found" }), {
            status: 404,
          })
        : real(input, init),
    );
    const tried =
      c.act === "accept"
        ? transport.proposals.accept({ proposal: p, body: "after" } as never)
        : transport.proposals[c.act]("prop_1");
    await expect(tried).rejects.toMatchObject(
      c.says
        ? { forPerson: true, message: expect.stringMatching(c.says) }
        : { forPerson: false, code: "not_found" },
    );
    // A new note's accept takes back the note it made.
    expect([...server.notes.keys()]).toEqual([target.note_id]);
    key.fill(0);
  });

  it("an undo of an edit's accept names no note", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before" });
    server.acceptsFor(target.note_id);
    const item = {
      proposal: proposal({ target_note_id: target.note_id }, "after", key),
      body: "after",
    } as unknown as DecryptedProposal;
    await transport.proposals.accept(item);

    await transport.proposals.undo("prop_1");

    const undo = server.calls.find((c) => c.path === "/proposals/prop_1/undo");
    expect(undo?.body).toBeUndefined();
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

  /// The review editor exists so the reviewer can fix a proposal before
  /// accepting it: the op and the new head both carry what they accepted.
  it("seals the reviewer's body, not the proposal's, into the op and the head", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before" });
    server.acceptsFor(target.note_id);
    const p = proposal({ target_note_id: target.note_id }, "agent body", key);

    await transport.proposals.accept({ proposal: p, body: "agent body" } as never, {
      body: "reviewed body",
    });

    expect((await transport.notes.readBody(target.note_id)).body).toBe("reviewed body");
    const accept = server.calls.find((c) => c.path === "/proposals/prop_1/accept");
    const op = (accept?.body?.edited_ops as Array<{ payload_ciphertext: string }>)[0];
    const opened = decryptEnvelope(
      op?.payload_ciphertext ?? "",
      key,
      adForOpUnderProposal("prop_1"),
    );
    expect(new TextDecoder().decode(opened)).toBe("reviewed body");
    key.fill(0);
  });

  describe("an accept from a page another device has since saved past", () => {
    // These guard the client side only: the transport surfaces the 409, sends
    // one accept with no retry, and seals the proposal's text, not the page's
    // cached body. The fake server compares body text, while the real server
    // compares snapshot lineage; that server check is covered by the Rust test
    // a_reseal_or_rename_is_not_an_edit_to_a_proposal_that_read_the_body in
    // crates/superstow-server/tests/bridges.rs.
    /** A note this device opened and never reads again. */
    async function openHere(): Promise<string> {
      const target = await transport.notes.createNote({ body: "first text" });
      expect((await transport.notes.readBody(target.note_id)).body).toBe("first text");
      return target.note_id;
    }

    /** A second device saves over the note. */
    async function saveElsewhere(noteId: string): Promise<Transport> {
      const other = makeTransport();
      await other.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
      const opened = await other.notes.readBody(noteId);
      await other.notes.patchBody(noteId, {
        body: "typed on the other device",
        opCount: opened.opCount + 1,
        previousSnapshotId: opened.snapshotId,
      });
      return other;
    }

    it("stops at the conflict when the agent read the older text", async () => {
      const key = await contentKeyFromServer();
      const noteId = await openHere();
      // The agent read the text this device shows.
      server.acceptsFor(noteId);
      const other = await saveElsewhere(noteId);
      const p = proposal({ target_note_id: noteId }, "first text, edited", key);

      const refused = await transport.proposals
        .accept({ proposal: p, body: "first text, edited" } as never)
        .then(
          () => null,
          (e: unknown) => e,
        );

      // The conflict the review screens show, not a quiet overwrite.
      expect(refused).toBeInstanceOf(ApiErrorResponse);
      expect(refused).toMatchObject({ status: 409, code: "conflict" });
      expect(server.calls.filter((c) => c.path === "/proposals/prop_1/accept")).toHaveLength(1);
      expect((await other.notes.readBody(noteId, { fresh: true })).body).toBe(
        "typed on the other device",
      );
      expect((await transport.notes.readBody(noteId, { fresh: true })).body).toBe(
        "typed on the other device",
      );
      other.lock();
      key.fill(0);
    });

    it("writes the agent's text, never this page's older one, when the agent read the newer", async () => {
      const key = await contentKeyFromServer();
      const noteId = await openHere();
      const other = await saveElsewhere(noteId);
      // The agent read the head the other device saved, and built on it.
      server.acceptsFor(noteId);
      const agentText = "typed on the other device, and an agent's line";
      const p = proposal({ target_note_id: noteId }, agentText, key);

      await transport.proposals.accept({ proposal: p, body: agentText } as never);

      expect((await other.notes.readBody(noteId, { fresh: true })).body).toBe(agentText);
      const here = (await transport.notes.readBody(noteId, { fresh: true })).body;
      expect(here).toBe(agentText);
      expect(here).not.toBe("first text");
      other.lock();
      key.fill(0);
    });
  });

  it("accepts an edit reading the documents, not the note, again first", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before" });
    await transport.notes.readBody(target.note_id); // the review screen's diff base
    const p = proposal({ target_note_id: target.note_id }, "edited body", key);
    const before = server.calls.length;

    await transport.proposals.accept({ proposal: p, body: "edited body" } as never);

    const made = server.calls.slice(before).map((c) => `${c.method} ${c.path}`);
    expect(made.sort()).toEqual([
      "GET /account",
      "GET /vault-docs",
      "POST /proposals/prop_1/accept",
    ]);
    key.fill(0);
  });

  it("does not move a note it read as private onto a shared key in an accept", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before", path: "own/plan" });
    await transport.notes.readBody(target.note_id);
    // Another device shares it and moves it into a shared folder after this one read
    // the note, so the rules do not share where this device last saw it. A move alone
    // would keep it private.
    const other = makeTransport();
    await other.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
    await other.notes.list();
    await other.folders.settings.set("work", "shared");
    await other.folders.settings.set("own/plan", "shared", "file");
    await other.notes.updateMetadata(target.note_id, { path: "work/plan" });
    other.lock();
    server.acceptsFor(target.note_id);
    const p = proposal({ target_note_id: target.note_id }, "edited body", key);

    // An accept refuses rather than trust the key the server names.
    await expect(
      transport.proposals.accept({ proposal: p, body: "edited body" } as never),
    ).rejects.toThrow(/Open it again, then accept/);

    const accepts = server.calls.filter((c) => c.path === "/proposals/prop_1/accept");
    const keys = accepts.map(
      (c) => (c.body?.materialized_snapshot as { seal_key: number }).seal_key,
    );
    expect(keys).toEqual([0]);
    key.fill(0);
  });

  it("after this tab un-shares a note, its saves and accepts are sealed under the content key", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before", path: "work/plan" });
    await transport.folders.settings.set("work", "shared");
    const opened = await transport.notes.readBody(target.note_id);
    await transport.folders.settings.set("work", null);
    expect(server.notes.get(target.note_id)?.seal_key).toBe(0);

    await transport.notes
      .patchBody(target.note_id, {
        body: "private now",
        opCount: opened.opCount + 1,
        previousSnapshotId: opened.snapshotId,
      })
      .catch(() => undefined);
    server.acceptsFor(target.note_id);
    const p = proposal({ target_note_id: target.note_id }, "private edit", key);
    await transport.proposals.accept({ proposal: p, body: "private edit" } as never);

    const keys = server.calls
      .filter(
        (c) =>
          (c.method === "PATCH" && c.path === `/notes/${target.note_id}`) ||
          c.path === "/proposals/prop_1/accept",
      )
      .map(
        (c) =>
          ((c.body?.snapshot ?? c.body?.materialized_snapshot) as { seal_key: number }).seal_key,
      );
    expect(keys).toEqual([0, 0]);
    key.fill(0);
  });

  it("will not seal a private note under a shared key because the server says so", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before", path: "journal/day" });
    await transport.notes.readBody(target.note_id);
    // The server claims the note is now under the shared key; no rule says so.
    const row = server.notes.get(target.note_id);
    if (!row) throw new Error("note missing");
    row.seal_key = 1;
    server.acceptsFor(target.note_id);
    const p = proposal({ target_note_id: target.note_id }, "private edit", key);

    // Its metadata no longer opens under the key named, so it is held as unreadable.
    await expect(
      transport.proposals.accept({ proposal: p, body: "private edit" } as never),
    ).rejects.toThrow(/could not be opened, so nothing new is written to it/);
    expect(server.calls.filter((c) => c.path === "/proposals/prop_1/accept")).toHaveLength(1);
    key.fill(0);
  });

  it("will not seal a shared note under an old shared key because the server says so", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before", path: "work/plan" });
    await transport.folders.settings.set("work", "shared");
    await transport.notes.readBody(target.note_id);
    // The server claims a key other than the current shared one.
    const row = server.notes.get(target.note_id);
    if (!row) throw new Error("note missing");
    row.seal_key = 7;
    server.acceptsFor(target.note_id);
    const p = proposal({ target_note_id: target.note_id }, "shared edit", key);

    await expect(
      transport.proposals.accept({ proposal: p, body: "shared edit" } as never),
    ).rejects.toMatchObject({
      code: "invalid_input",
      message: expect.stringMatching(/could not be opened, so nothing new is written to it/),
    });
    expect(server.calls.filter((c) => c.path === "/proposals/prop_1/accept")).toHaveLength(1);
    key.fill(0);
  });

  it("will not move a private note onto a shared key on a replayed sharing rule", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before", path: "work/plan" });
    await transport.folders.settings.set("work", "shared");
    const sharedRules = server.docs.get("access_rules");
    if (!sharedRules) throw new Error("no access_rules document");
    await transport.folders.settings.set("work", "private");
    await transport.notes.readBody(target.note_id);
    expect(server.notes.get(target.note_id)?.seal_key).toBe(0);
    // The server serves the rules from before the un-share and names key 1.
    server.docs.set("access_rules", { ...sharedRules });
    const row = server.notes.get(target.note_id);
    if (!row) throw new Error("note missing");
    row.seal_key = 1;
    server.acceptsFor(target.note_id);
    const p = proposal({ target_note_id: target.note_id }, "private edit", key);

    await transport.proposals
      .accept({ proposal: p, body: "private edit" } as never)
      .catch(() => {});

    const keys = server.calls
      .filter((c) => c.path === "/proposals/prop_1/accept")
      .map((c) => (c.body?.materialized_snapshot as { seal_key: number }).seal_key);
    expect(keys).toEqual([0]);
    key.fill(0);
  });

  it("does not retry an accept refused for any other reason", async () => {
    const key = await contentKeyFromServer();
    const target = await transport.notes.createNote({ body: "before" });
    const p = proposal({ target_note_id: target.note_id }, "edited", key);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "conflict", message: "stale", details: {} }), {
        status: 409,
        headers: { "content-type": "application/json" },
      }),
    );
    await expect(
      transport.proposals.accept({ proposal: p, body: "edited" } as never),
    ).rejects.toThrow();
    // The refused call never reached the fake; a retry would have.
    expect(server.calls.filter((c) => c.path === "/proposals/prop_1/accept")).toHaveLength(0);
    key.fill(0);
  });

  describe("opened bodies", () => {
    const reads = (noteId: string) =>
      server.calls.filter((c) => c.method === "GET" && c.path === `/notes/${noteId}`).length;

    it("opens a note it already read without asking the server again", async () => {
      const note = await transport.notes.createNote({ body: "hello" });
      await transport.notes.readBody(note.note_id);
      const again = await transport.notes.readBody(note.note_id);
      expect(again.body).toBe("hello");
      expect(reads(note.note_id)).toBe(1);
    });

    it("keeps what this tab saved, so reopening needs no request", async () => {
      const note = await transport.notes.createNote({ body: "one" });
      const read = await transport.notes.readBody(note.note_id);
      await transport.notes.patchBody(note.note_id, {
        body: "two",
        opCount: read.opCount,
        previousSnapshotId: read.snapshotId,
      });
      expect((await transport.notes.readBody(note.note_id)).body).toBe("two");
      expect(reads(note.note_id)).toBe(1);
    });

    it("reads a note again once another device changed it", async () => {
      const note = await transport.notes.createNote({ body: "mine" });
      await transport.notes.readBody(note.note_id);

      const other = makeTransport();
      await other.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
      await other.notes.list();
      const theirs = await other.notes.readBody(note.note_id);
      await other.notes.patchBody(note.note_id, {
        body: "theirs",
        opCount: theirs.opCount,
        previousSnapshotId: theirs.snapshotId,
      });
      other.lock();

      // The realtime event refreshes the list; the note's version moved.
      await transport.notes.list();
      expect((await transport.notes.readBody(note.note_id)).body).toBe("theirs");
    });

    // Another device saves a note this tab read, before the export starts, or one
    // it has not read, while the export reads: after its list and before its
    // request for the bodies.
    it.each([
      "before the export",
      "while the export reads",
    ] as const)("reads the bodies for an export together, each as it is now: saved %s", async (when) => {
      const mine = await transport.notes.createNote({ body: "mine" });
      const kept = await transport.notes.createNote({ body: "kept" });
      if (when === "before the export") await transport.notes.readBody(mine.note_id);

      const other = makeTransport();
      await other.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
      await other.notes.list();
      const theirs = await other.notes.readBody(mine.note_id);
      const save = () =>
        other.notes.patchBody(mine.note_id, {
          body: "theirs",
          opCount: theirs.opCount,
          previousSnapshotId: theirs.snapshotId,
        });
      if (when === "before the export") await save();
      else {
        let armed = true;
        intercept(async (method, path) => {
          if (armed && method === "POST" && path === "/notes/heads") {
            armed = false;
            await save();
          }
          return null;
        });
      }

      const before = server.calls.length;
      const { bodies } = await transport.notes.readBodies([mine.note_id, kept.note_id]);
      other.lock();
      expect(Object.fromEntries(bodies)).toEqual({
        [mine.note_id]: "theirs",
        [kept.note_id]: "kept",
      });
      // Not one request per note.
      const reads = server.calls
        .slice(before)
        .filter((c) => c.method === "GET" && c.path.startsWith("/notes/"));
      expect(reads).toEqual([]);
    });

    it("reads a note fresh after an undo moved its head back", async () => {
      const key = await contentKeyFromServer();
      const note = await transport.notes.createNote({ body: "before" });
      await transport.notes.readBody(note.note_id);
      server.acceptsFor(note.note_id);
      const p = proposal({ target_note_id: note.note_id }, "edited", key);
      await transport.proposals.accept({ proposal: p, body: "edited" } as never);
      expect((await transport.notes.readBody(note.note_id)).body).toBe("edited");
      const before = reads(note.note_id);

      await transport.proposals.undo("prop_1");
      expect((await transport.notes.readBody(note.note_id)).body).toBe("before");
      expect(reads(note.note_id)).toBe(before + 1);
      key.fill(0);
    });

    it("does not keep a body that arrives after a lock", async () => {
      const note = await transport.notes.createNote({ body: "x" });
      const real = globalThis.fetch;
      let release: () => void = () => undefined;
      const held = new Promise<void>((r) => {
        release = r;
      });
      vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (...args) => {
        await held;
        return real(...args);
      });
      const late = transport.notes.readBody(note.note_id).catch(() => undefined);
      transport.lock();
      await transport.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
      await transport.notes.list();
      release();
      await late;

      await transport.notes.readBody(note.note_id);
      expect(reads(note.note_id)).toBe(2);
    });

    it("does not ask for placeholders, which have no body", async () => {
      await transport.notes.createNote({ body: null as never, path: "empty one" });
      await transport.notes.createNote({ body: "a lime", path: "full one" });
      await transport.notes.search("lime");
      await transport.notes.search("lime");
      const asked = server.calls
        .filter((c) => c.path === "/notes/heads")
        .flatMap((c) => c.body?.note_ids as string[]);
      expect(asked).toHaveLength(1);
    });

    it("asks again for the bodies a capped response left out", async () => {
      server.capHeads(2);
      const made: string[] = [];
      for (let i = 0; i < 5; i++) {
        made.push((await transport.notes.createNote({ body: `kiwi ${i}` })).note_id);
      }
      const found = await transport.notes.search("kiwi");
      expect(new Set(found.notes.map((n) => n.note_id))).toEqual(new Set(made));
      expect(server.calls.filter((c) => c.path === "/notes/heads")).toHaveLength(3);
    });

    it("says so when a search could not read the bodies, and matches names only", async () => {
      const note = await transport.notes.createNote({ body: "a quince", path: "fruit" });
      // The fake server's own fetch: a second spy would wrap itself.
      const fetchSpy = vi.mocked(globalThis.fetch);
      const real = fetchSpy.getMockImplementation();
      if (!real) throw new Error("the fake server is not installed");
      fetchSpy.mockImplementation(async (input, init) => {
        if (String(input).endsWith("/notes/heads")) throw new TypeError("network down");
        return real(input, init);
      });
      const byBody = await transport.notes.search("quince");
      expect(byBody).toEqual({ notes: [], complete: false });
      const byName = await transport.notes.search("fruit");
      expect(byName.complete).toBe(false);
      expect(byName.notes.map((n) => n.note_id)).toEqual([note.note_id]);

      fetchSpy.mockImplementation(real);
      const read = await transport.notes.search("quince");
      expect(read.complete).toBe(true);
      expect(read.notes.map((n) => n.note_id)).toEqual([note.note_id]);
    });

    it("asks the server when told to read fresh", async () => {
      const note = await transport.notes.createNote({ body: "x" });
      await transport.notes.readBody(note.note_id);
      await transport.notes.readBody(note.note_id, { fresh: true });
      expect(reads(note.note_id)).toBe(2);
    });

    it("forgets every opened body on lock", async () => {
      const note = await transport.notes.createNote({ body: "x" });
      await transport.notes.readBody(note.note_id);
      transport.lock();
      await transport.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
      await transport.notes.list();
      await transport.notes.readBody(note.note_id);
      expect(reads(note.note_id)).toBe(2);
    });

    it("reads bodies for search a hundred to a request, then reuses them", async () => {
      const made: string[] = [];
      for (let i = 0; i < 250; i++) {
        made.push(
          (await transport.notes.createNote({ body: i === 7 ? "a zebra" : `note ${i}` })).note_id,
        );
      }
      transport.notes.prepareSearch();
      const found = await transport.notes.search("zebra");

      expect(found.notes.map((n) => n.note_id)).toEqual([made[7]]);
      const heads = server.calls.filter((c) => c.path === "/notes/heads");
      expect(heads).toHaveLength(3);
      for (const h of heads) expect((h.body?.note_ids as string[]).length).toBeLessThanOrEqual(100);
      expect(server.calls.some((c) => c.method === "GET" && /^\/notes\/note_/.test(c.path))).toBe(
        false,
      );

      // A second search, and opening a note, need no body requests at all.
      await transport.notes.search("note");
      await transport.notes.readBody(made[3] as string);
      expect(server.calls.filter((c) => c.path === "/notes/heads")).toHaveLength(3);
      expect(reads(made[3] as string)).toBe(0);
    });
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
