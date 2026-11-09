/**
 * Pins by bridge id: the sealed `bridges` document names each approved bridge by
 * id and by the key this page approved, and a key is only ever taken from there.
 * Every wrap made here is recorded, so a test can say whom it went to.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { KdfParams, Proposal } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import {
  adForProposal,
  adForVaultDoc,
  decryptEnvelope,
  deriveKek,
  encryptEnvelope,
  fingerprintOf,
  sharedKeyFor,
  unwrapContentKey,
} from "@/lib/crypto";
import { type BridgePin, decodeBridges, decodeRules } from "@/lib/folders/vault-docs";
import { createTestSessionStore } from "@/lib/session/store";
import { TransportLockedError } from "@/lib/transport/errors";
import { createHttpTransport } from "@/lib/transport/http";
import type { Transport } from "@/lib/transport/types";
import { APPROVAL_SECRET, type FakeServer, installFakeServer, reboundDoc } from "./fake-server";

const wrappedFor = vi.hoisted(() => [] as Uint8Array[]);
vi.mock("@/lib/crypto", async (original) => {
  const real = await original<typeof import("@/lib/crypto")>();
  return {
    ...real,
    sealSharedKeyForBridge: (
      pk: Uint8Array,
      key: Uint8Array,
      account: string,
      version: number,
      secret: string,
    ) => {
      wrappedFor.push(pk);
      return real.sealSharedKeyForBridge(pk, key, account, version, secret);
    },
  };
});

const KDF: KdfParams = {
  algorithm: "argon2id",
  v: 19,
  t: 2,
  m: 19456,
  p: 1,
  salt: "AAECAwQFBgcICQoLDA0ODw==",
};
const SECRET = {
  passphrase: "correct horse battery staple",
  accountId: "ACRN-TEST-0001",
  kdfParams: KDF,
};

async function unlocked(): Promise<Transport> {
  const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
  const t = createHttpTransport({ api, draftBackend: {} as never });
  await t.unlock(SECRET);
  return t;
}

const b64 = (pk: Uint8Array) =>
  btoa(String.fromCharCode(...pk))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function bridgeKey(fill: number): { b64: string; fingerprint: string } {
  const pk = new Uint8Array(32).fill(fill);
  return { b64: b64(pk), fingerprint: fingerprintOf(pk) };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const down = () => json(503, { code: "unavailable", message: "down" });

function intercept(answer: (method: string, path: string, body: unknown) => Response | null) {
  const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
  const inner = spy.getMockImplementation();
  if (!inner) throw new Error("fake server not installed");
  spy.mockImplementation(async (input, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    return answer(method, new URL(String(input)).pathname, body) ?? inner(input, init);
  });
}

const noAnswer = (): never => {
  throw new TypeError("Failed to fetch");
};
const isDelete = (method: string, path: string, id: string) =>
  method === "DELETE" && path.endsWith(`/bridges/${id}`);
const isList = (method: string, path: string) => method === "GET" && path.endsWith("/bridges");
const isBatch = (method: string, path: string) =>
  method === "POST" && path.endsWith("/notes/batch");

describe("bridge pins", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    wrappedFor.length = 0;
    server = installFakeServer(KDF);
    server.requireExactBridges();
    transport = await unlocked();
  });
  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  async function approveOn(t: Transport, fill: number, id: string) {
    const k = bridgeKey(fill);
    server.addBridgeRequest({
      request_id: id,
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label: id,
    });
    const r = await t.bridges.find(k.fingerprint);
    return t.bridges.approve(r as NonNullable<typeof r>, APPROVAL_SECRET);
  }
  const approve = (fill: number, id: string) => approveOn(transport, fill, id);

  async function contentKey(): Promise<Uint8Array> {
    const door = server.wraps[0];
    if (!door) throw new Error("the account has no door");
    const kek = await deriveKek(SECRET.passphrase, door.kdf_params);
    return unwrapContentKey(door.wrapped_key, kek, SECRET.accountId);
  }

  /** The bridges document as stored. */
  async function pins(): Promise<ReadonlyArray<BridgePin>> {
    const doc = server.docs.get("bridges");
    if (!doc) return [];
    return decodeBridges(
      decryptEnvelope(doc.payload, await contentKey(), adForVaultDoc("bridges", doc.version)),
    ).pins;
  }
  const pinnedKeys = async () => (await pins()).map((p) => p.key);

  async function sealDoc(value: unknown) {
    const doc = server.docs.get("bridges");
    server.docs.set("bridges", {
      payload: encryptEnvelope(
        new TextEncoder().encode(JSON.stringify(value)),
        await contentKey(),
        adForVaultDoc("bridges", doc?.version ?? 1),
      ),
      version: doc?.version ?? 1,
    });
  }

  const row = (id: string) => {
    const found = server.bridges.find((b) => b.bridge_id === id);
    if (!found) throw new Error(`no row ${id}`);
    return found;
  };

  const listedRow = async (id: string) =>
    (await transport.bridges.list()).find((b) => b.bridge_id === id);

  async function shared() {
    await transport.folders.settings.set("work", "shared");
    return transport.notes.createNote({ body: "x", path: "work/a" });
  }

  describe("78: a refused revoke whose list also fails", () => {
    it("the next shared write is refused until a DELETE lands, and the bridge is left out", async () => {
      await shared();
      const gone = await approve(0x11, "breq_gone");
      const other = await approve(0x12, "breq_other");
      let fail = true;
      let deleted = false;
      intercept((method, path) => {
        if (fail && isDelete(method, path, gone.bridge_id)) {
          deleted = true;
          return down();
        }
        if (fail && deleted && isList(method, path)) return down();
        return null;
      });
      await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(/Disconnect it again/);
      fail = false;

      await expect(transport.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Disconnect it again/,
      );

      expect(server.notes.size).toBe(1);
      expect(row(gone.bridge_id).revoked_at).toBeNull();
      expect(await pinnedKeys()).not.toContain(bridgeKey(0x11).b64);
      // The person asked for it gone, and it is not: the row goes on saying so.
      expect(await listedRow(gone.bridge_id)).toMatchObject({ revoke_unconfirmed: true });

      await transport.bridges.revoke(gone.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(row(gone.bridge_id).shared_key_version).toBe(1);
      expect(row(other.bridge_id).shared_key_version).toBe(2);
      expect(
        (await transport.notes.createNote({ body: "new", path: "work/new" })).note_id,
      ).toBeTruthy();
    });

    it("while the list keeps failing, says so, and seals nothing under a shared key", async () => {
      const note = await shared();
      const kept = await approve(0x13, "breq_kept");
      let failList = false;
      intercept((method, path) => {
        if (isDelete(method, path, kept.bridge_id)) {
          failList = true;
          return down();
        }
        if (failList && isList(method, path)) return down();
        return null;
      });
      await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow();
      const payload = server.notes.get(note.note_id)?.snapshot.payload;

      await expect(transport.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /not been confirmed/,
      );

      expect(server.notes.size).toBe(1);
      expect(server.notes.get(note.note_id)?.snapshot.payload).toBe(payload);
    });
  });

  describe("W5: a revoke with no answer", () => {
    it("the re-list fails too: the next shared write finds it listed and is refused", async () => {
      await shared();
      const bridge = await approve(0x21, "breq_hung");
      let fail = true;
      let deleted = false;
      intercept((method, path) => {
        if (fail && isDelete(method, path, bridge.bridge_id)) {
          deleted = true;
          noAnswer();
        }
        if (fail && deleted && isList(method, path)) return down();
        return null;
      });
      await expect(transport.bridges.revoke(bridge.bridge_id)).rejects.toThrow(
        /Disconnect it again/,
      );
      fail = false;

      await expect(transport.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Disconnect it again/,
      );

      expect(row(bridge.bridge_id).shared_key_version).toBe(1);
      expect(await pinnedKeys()).not.toContain(bridgeKey(0x21).b64);
    });

    it("a revoke this page does not know of: the save is refused, the debt is paid", async () => {
      const note = await shared();
      const bridge = await approve(0x22, "breq_late");
      const read = await transport.notes.readBody(note.note_id, { fresh: true });
      const landed = server.notes.get(note.note_id)?.snapshot.payload;
      // Another tab's Disconnect. The bridge holds key 1, and this page cannot know.
      row(bridge.bridge_id).revoked_at = "2026-11-04T00:00:00Z";

      const refusal = await transport.notes
        .patchBody(note.note_id, {
          body: "typed after the revoke",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        })
        .catch((err) => err);

      expect(refusal).toBeInstanceOf(ApiErrorResponse);
      expect((refusal as ApiErrorResponse).code).toBe("conflict");
      expect(server.notes.get(note.note_id)?.snapshot.payload).not.toBe(landed);
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
      expect(row(bridge.bridge_id).shared_key_version).toBe(1);

      const again = await transport.notes.readBody(note.note_id, { fresh: true });
      await transport.notes.patchBody(note.note_id, {
        body: "typed after the revoke",
        opCount: again.opCount + 1,
        previousSnapshotId: again.snapshotId,
      });
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
    });

    it("the same, on an accept: it pays the debt and lands under the next key", async () => {
      const note = await shared();
      const bridge = await approve(0x23, "breq_late");
      await transport.notes.list();
      row(bridge.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
      server.acceptsFor(note.note_id);
      const key = await contentKey();
      const proposal = {
        proposal_id: "prop_1",
        target_note_id: note.note_id,
        pairing_id: "pair_1",
        nonce: "",
        associated_data: "",
        status: "pending",
        created_at: "2026-10-08T00:00:00Z",
        resolved_at: null,
        resolution_reason_ciphertext: null,
        body_ciphertext: encryptEnvelope(
          new TextEncoder().encode("B"),
          key,
          adForProposal("prop_1", "pair_1"),
        ),
      } as unknown as Proposal;

      await transport.proposals.accept({ proposal, body: "B" } as never);

      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
      expect(row(bridge.bridge_id).shared_key_version).toBe(1);
    });
  });

  describe("79: a failed DELETE writes no pin back", () => {
    it("is reported, shown as not confirmed, and only a DELETE that lands clears it", async () => {
      await shared();
      const gone = await approve(0x31, "breq_gone");
      const other = await approve(0x32, "breq_other");
      let failDelete = true;
      intercept((method, path) => {
        if (failDelete && isDelete(method, path, gone.bridge_id)) {
          failDelete = false;
          return down();
        }
        return null;
      });

      await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(/Disconnect it again/);

      const written = server.docs.get("bridges")?.version;
      expect(await pinnedKeys()).not.toContain(bridgeKey(0x31).b64);
      const listed = await transport.bridges.list();
      expect(listed.find((b) => b.bridge_id === gone.bridge_id)).toMatchObject({
        revoke_unconfirmed: true,
      });
      expect(listed.find((b) => b.bridge_id === other.bridge_id)).not.toHaveProperty(
        "revoke_unconfirmed",
      );

      await expect(transport.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Disconnect it again/,
      );

      expect(server.docs.get("bridges")?.version).toBe(written);
      expect(await listedRow(gone.bridge_id)).toMatchObject({ revoke_unconfirmed: true });

      await transport.bridges.revoke(gone.bridge_id);
      expect(await listedRow(gone.bridge_id)).not.toHaveProperty("revoke_unconfirmed");
      expect(row(gone.bridge_id).shared_key_version).toBe(1);
      expect(row(other.bridge_id).shared_key_version).toBe(2);
    });

    it("that keeps failing says to disconnect it again, and that cures it", async () => {
      await shared();
      const kept = await approve(0x33, "breq_kept");
      let failing = false;
      let failDelete = true;
      intercept((method, path) => {
        if (failDelete && isDelete(method, path, kept.bridge_id)) {
          failDelete = false;
          failing = true;
          return down();
        }
        if (failing && isBatch(method, path)) return down();
        return null;
      });
      await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow(/Disconnect it again/);

      await expect(transport.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Disconnect it again/,
      );
      failing = false;

      await transport.bridges.revoke(kept.bridge_id);

      expect(row(kept.bridge_id).revoked_at).not.toBeNull();
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrappedFor.filter((pk) => b64(pk) === bridgeKey(0x33).b64)).toHaveLength(1);
    });
  });

  describe("W6: a revoke belongs to the account it started for", () => {
    it("a lock during the unpin's round trip: no DELETE, and the next shared write is refused", async () => {
      await shared();
      const kept = await approve(0x35, "breq_kept");
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      let armed = true;
      spy.mockImplementation(async (input, init) => {
        const res = await inner(input, init);
        if (armed && (init?.method ?? "GET") === "POST" && String(input).endsWith("/notes/batch")) {
          armed = false;
          transport.lock();
        }
        return res;
      });

      await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toBeInstanceOf(
        TransportLockedError,
      );

      expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
      expect(await pinnedKeys()).not.toContain(bridgeKey(0x35).b64);
      await transport.unlock(SECRET);
      await transport.notes.list();

      await expect(transport.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Disconnect it again/,
      );

      expect(await pinnedKeys()).not.toContain(bridgeKey(0x35).b64);
      // No DELETE was ever sent, and the person's message went to a locked page.
      expect(await listedRow(kept.bridge_id)).toMatchObject({ revoke_unconfirmed: true });
    });

    it("an unpin that lands with no answer: the next shared write is refused, and a retry cures it", async () => {
      await shared();
      const kept = await approve(0x37, "breq_kept");
      const other = await approve(0x38, "breq_other");
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      let armed = true;
      spy.mockImplementation(async (input, init) => {
        const res = await inner(input, init);
        if (armed && (init?.method ?? "GET") === "POST" && String(input).endsWith("/notes/batch")) {
          armed = false;
          noAnswer();
        }
        return res;
      });
      await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow(/Disconnect it again/);
      expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);

      await expect(transport.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Disconnect it again/,
      );

      expect(await pinnedKeys()).not.toContain(bridgeKey(0x37).b64);
      await transport.bridges.revoke(kept.bridge_id);
      expect(row(kept.bridge_id).revoked_at).not.toBeNull();
      expect(row(kept.bridge_id).shared_key_version).toBe(1);
      expect(row(other.bridge_id).shared_key_version).toBe(2);
    });

    it("another account's list during a hung DELETE says nothing about this one", async () => {
      await shared();
      const bridge = await approve(0x39, "breq_hung");
      let release: () => void = () => undefined;
      let locked = false;
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      spy.mockImplementation(async (input, init) => {
        const method = init?.method ?? "GET";
        const path = new URL(String(input)).pathname;
        if (!locked && isDelete(method, path, bridge.bridge_id)) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          locked = true;
          transport.lock();
          noAnswer();
        }
        // The next account's rows: this one's bridge is not among them.
        if (locked && isList(method, path)) return json(200, []);
        return inner(input, init);
      });

      const revoking = transport.bridges.revoke(bridge.bridge_id).catch((err: Error) => err);
      await vi.waitFor(() => expect(server.docs.get("bridges")?.version).toBeGreaterThan(1));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      release();
      const outcome = await revoking;
      expect((outcome as Error).message).not.toMatch(/Disconnected/);
      spy.mockImplementation(inner);
      await transport.unlock(SECRET);
      await transport.notes.list();

      await expect(transport.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Disconnect it again/,
      );

      expect(row(bridge.bridge_id).revoked_at).toBeNull();
      expect(await pinnedKeys()).not.toContain(bridgeKey(0x39).b64);
    });

    it("another tab's DELETE landing while a rotation is on its way: it reads again and lands", async () => {
      const note = await shared();
      const gone = await approve(0x3a, "breq_gone");
      const other = await approve(0x3d, "breq_other");
      let landOnRotation = true;
      intercept((method, path, body) => {
        if (
          landOnRotation &&
          isBatch(method, path) &&
          (body as { rotation?: unknown }).rotation !== undefined
        ) {
          landOnRotation = false;
          row(other.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
        }
        return null;
      });

      await transport.bridges.revoke(gone.bridge_id);

      expect(server.sharedKeyVersion()).toBe(2);
      expect(row(gone.bridge_id).shared_key_version).toBe(1);
      expect(row(other.bridge_id).shared_key_version).toBe(1);
      expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
    });

    it("an unpin refused: no DELETE, and the row says it was not confirmed", async () => {
      await shared();
      const kept = await approve(0x36, "breq_kept");
      intercept((method, path) =>
        isBatch(method, path) ? json(403, { code: "forbidden", message: "no" }) : null,
      );

      await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow(/Disconnect it again/);

      expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
      expect(await listedRow(kept.bridge_id)).toMatchObject({ revoke_unconfirmed: true });
    });

    it("an unpin that lands and answers a gateway error: the row says so, and the pin stays off", async () => {
      await shared();
      const kept = await approve(0x3b, "breq_kept");
      const other = await approve(0x3c, "breq_other");
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      let armed = true;
      spy.mockImplementation(async (input, init) => {
        const res = await inner(input, init);
        if (armed && (init?.method ?? "GET") === "POST" && String(input).endsWith("/notes/batch")) {
          armed = false;
          return json(504, { code: "server_error", message: "gateway timeout" });
        }
        return res;
      });

      await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow();

      expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
      expect(await listedRow(kept.bridge_id)).toMatchObject({ revoke_unconfirmed: true });
      await expect(transport.notes.createNote({ body: "new", path: "work/new" })).rejects.toThrow(
        /Disconnect it again/,
      );
      expect(await pinnedKeys()).not.toContain(bridgeKey(0x3b).b64);
      await transport.bridges.revoke(kept.bridge_id);
      expect(row(kept.bridge_id).shared_key_version).toBe(1);
      expect(row(other.bridge_id).shared_key_version).toBe(2);
    });
  });

  describe("80: one key, one active row", () => {
    it("two active rows with one key: a Disconnect takes the key from both, and the other row says so", async () => {
      const note = await shared();
      const first = await approve(0x41, "breq_first");
      const k = bridgeKey(0x41);
      server.bridges.push({ ...row(first.bridge_id), bridge_id: "pair_second", label: "second" });
      const doc = await pins();
      await sealDoc({
        v: 3,
        shared_key_version: 1,
        pins: [...doc, { bridge_id: "pair_second", key: k.b64, auth: APPROVAL_SECRET }],
      });
      wrappedFor.length = 0;

      // The page cannot tell a real second row from a pin whose approve never
      // landed, so the key goes, and the server's refusal names the row left.
      await expect(transport.bridges.revoke(first.bridge_id)).rejects.toThrow(/"second"/);

      expect(wrappedFor.map(b64)).not.toContain(k.b64);
      expect(await pins()).toEqual([]);
      expect(await listedRow("pair_second")).toMatchObject({ revoke_unconfirmed: true });

      await transport.bridges.revoke("pair_second");

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      expect(wrappedFor.map(b64)).not.toContain(k.b64);
      expect(await listedRow("pair_second")).not.toHaveProperty("revoke_unconfirmed");
    });

    it("a pin left by an approve with no answer goes with the Disconnect of its key", async () => {
      await shared();
      const k = bridgeKey(0x44);
      server.addBridgeRequest({
        request_id: "breq_k",
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: "k",
      });
      const request = await transport.bridges.find(k.fingerprint);
      const req = request as NonNullable<typeof request>;
      let ghost = "";
      let armed = true;
      intercept((method, path, body) => {
        if (armed && method === "POST" && path.endsWith("/approve")) {
          armed = false;
          ghost = (body as { bridge_id: string }).bridge_id;
          noAnswer();
        }
        return null;
      });
      await expect(transport.bridges.approve(req, APPROVAL_SECRET)).rejects.toThrow();
      const second = await transport.bridges.approve(req, APPROVAL_SECRET);
      expect((await pins()).map((p) => p.bridge_id).sort()).toEqual(
        [ghost, second.bridge_id].sort(),
      );
      // The server kept the first POST, and lists it when the rotation reads.
      server.bridges.push({ ...row(second.bridge_id), bridge_id: ghost });
      wrappedFor.length = 0;

      await transport.bridges.revoke(second.bridge_id).catch(() => undefined);

      expect(row(second.bridge_id).revoked_at).not.toBeNull();
      expect(wrappedFor.map(b64)).not.toContain(k.b64);
      expect(await pinnedKeys()).not.toContain(k.b64);
      expect(await listedRow(ghost)).toMatchObject({ revoke_unconfirmed: true });
    });

    it("W4: a second approve of a key still connected is refused, with nothing changed", async () => {
      await shared();
      await approve(0x42, "breq_first");
      const before = await pins();
      const wraps = wrappedFor.length;

      await expect(approve(0x42, "breq_again")).rejects.toThrow(/already connected/);

      expect(server.bridges).toHaveLength(1);
      expect(await pins()).toEqual(before);
      expect(wrappedFor).toHaveLength(wraps);
    });

    it("the server's refusal of a second row says the same, and takes the pin back", async () => {
      await shared();
      const k = bridgeKey(0x43);
      // Connected on the server, and not pinned here: nothing here can tell.
      server.injectBridge(k.b64);

      await expect(approve(0x43, "breq_again")).rejects.toThrow(/already connected/);

      expect(await pinnedKeys()).not.toContain(k.b64);
    });
  });

  describe("an approve with no answer that lands during a second try", () => {
    it("the second try's refusal leaves the first pin, and rotations keep the bridge", async () => {
      await shared();
      const k = bridgeKey(0x53);
      server.addBridgeRequest({
        request_id: "breq_h",
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: "h",
      });
      const request = await transport.bridges.find(k.fingerprint);
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      let held: (() => Promise<Response>) | null = null;
      let armed = true;
      spy.mockImplementation(async (input, init) => {
        const isApprove =
          (init?.method ?? "GET") === "POST" &&
          new URL(String(input)).pathname.endsWith("/approve");
        if (isApprove && armed) {
          armed = false;
          held = () => inner(input, init);
          noAnswer();
        }
        if (isApprove && held) {
          await held();
          held = null;
        }
        return inner(input, init);
      });
      const req = request as NonNullable<typeof request>;
      await expect(transport.bridges.approve(req, APPROVAL_SECRET)).rejects.toThrow();

      // 246: refused as no longer waiting, the second try finds the first one landed.
      const second = await transport.bridges.approve(req, APPROVAL_SECRET);

      const connected = server.bridges.find((b) => b.public_key === k.b64);
      if (!connected) throw new Error("the first approve did not land");
      expect(second.bridge_id).toBe(connected.bridge_id);
      expect((await pins()).map((p) => p.bridge_id)).toContain(connected.bridge_id);
      const other = await approve(0x54, "breq_other");
      await transport.bridges.revoke(other.bridge_id);
      expect(connected.shared_key_version).toBe(2);
    });
  });

  describe("the fake against the real server", () => {
    it("an approve checks the id before anything else", async () => {
      const res = await fetch("https://x/api/v1/bridges/requests/nope/approve", {
        method: "POST",
        body: JSON.stringify({ bridge_id: "bad", wrapped_shared_key: "w", shared_key_version: 99 }),
      });
      expect(res.status).toBe(400);
    });
  });

  describe("W2: an approve the server refuses", () => {
    it("takes its pin back, so a server that lists it after all gets no wrap", async () => {
      await shared();
      const other = await approve(0x51, "breq_other");
      const k = bridgeKey(0x52);
      server.addBridgeRequest({
        request_id: "breq_stale",
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: "stale",
      });
      const request = await transport.bridges.find(k.fingerprint);
      let sent: string | undefined;
      intercept((method, path, body) => {
        if (method === "POST" && path.endsWith("/approve")) {
          sent = (body as { bridge_id?: string }).bridge_id;
          return json(404, { code: "not_found", message: "no such request" });
        }
        return null;
      });

      await expect(
        transport.bridges.approve(request as NonNullable<typeof request>, APPROVAL_SECRET),
      ).rejects.toThrow();

      expect(await pinnedKeys()).not.toContain(k.b64);
      // It lists the bridge after all, and goes on not insisting.
      server.requireExactBridges(false);
      server.bridges.push({
        ...row(other.bridge_id),
        bridge_id: sent ?? "pair_breq_stale",
        public_key: k.b64,
      });
      wrappedFor.length = 0;
      await transport.bridges.revoke(other.bridge_id).catch(() => undefined);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrappedFor.map(b64)).not.toContain(k.b64);
    });
  });

  describe("W2: an approve refused and then stopped on the way to its next try", () => {
    it("takes its pin back, though the read before that try is refused", async () => {
      await shared();
      const other = await approve(0x55, "breq_other");
      const k = bridgeKey(0x56);
      server.addBridgeRequest({
        request_id: "breq_r",
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: "r",
      });
      const request = await transport.bridges.find(k.fingerprint);
      let sent = "";
      let refuse = true;
      let oldAccount = false;
      intercept((method, path, body) => {
        if (refuse && method === "POST" && path.endsWith("/approve")) {
          refuse = false;
          oldAccount = true;
          sent = (body as { bridge_id: string }).bridge_id;
          return json(409, { code: "conflict", message: "the key moved", details: {} });
        }
        if (oldAccount && method === "GET" && path.endsWith("/account")) {
          oldAccount = false;
          return json(200, {
            account_id: SECRET.accountId,
            status: "active",
            paid_through_at: null,
            last_login_at: null,
            created_at: "2026-10-10T00:00:00Z",
            shared_key_version: 0,
          });
        }
        return null;
      });

      await expect(
        transport.bridges.approve(request as NonNullable<typeof request>, APPROVAL_SECRET),
      ).rejects.toThrow(/older/);

      expect(await pinnedKeys()).not.toContain(k.b64);
      server.requireExactBridges(false);
      server.bridges.push({ ...row(other.bridge_id), bridge_id: sent, public_key: k.b64 });
      wrappedFor.length = 0;
      await transport.bridges.revoke(other.bridge_id).catch(() => undefined);
      expect(wrappedFor.map(b64)).not.toContain(k.b64);
    });

    it("an approve that lands behind a refusal is not called a disconnect", async () => {
      await shared();
      const other = await approve(0x57, "breq_other");
      const k = bridgeKey(0x58);
      server.addBridgeRequest({
        request_id: "breq_p",
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: "p",
      });
      const request = await transport.bridges.find(k.fingerprint);
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      let armed = true;
      spy.mockImplementation(async (input, init) => {
        const res = await inner(input, init);
        if (armed && new URL(String(input)).pathname.endsWith("/approve")) {
          armed = false;
          return json(429, { code: "rate_limited", message: "slow down" });
        }
        return res;
      });
      await expect(
        transport.bridges.approve(request as NonNullable<typeof request>, APPROVAL_SECRET),
      ).rejects.toThrow();
      const landed = server.bridges.find((b) => b.public_key === k.b64);
      if (!landed) throw new Error("the approve did not land");

      const refusal = (await transport.bridges
        .revoke(other.bridge_id)
        .catch((err) => err)) as Error;

      expect(refusal.message).toContain(`"p" (${k.fingerprint})`);
      expect(refusal.message).toMatch(/tried to approve/);
      expect(refusal.message).not.toMatch(/A disconnect did not finish/);
      expect(await listedRow(landed.bridge_id)).toMatchObject({ revoke_unconfirmed: true });
      expect(wrappedFor.filter((pk) => b64(pk) === k.b64)).toHaveLength(1);

      await transport.bridges.revoke(landed.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
    });
  });

  describe("128: a revoke in one tab and a re-approve in another", () => {
    it("the first tab's pin write keeps it, and the next rotation lands", async () => {
      await shared();
      const k = bridgeKey(0x61);
      const first = await approve(0x61, "breq_k1");
      await transport.bridges.revoke(first.bridge_id);
      const tabB = await unlocked();
      await tabB.notes.list();
      const again = await approveOn(tabB, 0x61, "breq_k2");
      expect(await pinnedKeys()).toContain(k.b64);

      // Tab A writes the pins, for another bridge.
      const other = await approve(0x62, "breq_other");
      expect(await pinnedKeys()).toContain(k.b64);

      await tabB.bridges.revoke(other.bridge_id);

      expect(server.sharedKeyVersion()).toBe(3);
      expect(row(again.bridge_id).shared_key_version).toBe(3);
      tabB.lock();
    });

    it("the id it revoked stays off the list, whatever the server serves", async () => {
      await shared();
      const k = bridgeKey(0x63);
      const first = await approve(0x63, "breq_k1");
      const stale = server.docs.get("bridges");
      if (!stale) throw new Error("no bridges document");
      await transport.bridges.revoke(first.bridge_id);
      const current = server.docs.get("bridges");
      server.docs.set(
        "bridges",
        await reboundDoc(server, SECRET, "bridges", stale, current?.version ?? 1),
      );
      // Replayed at the current key version, as a server could with the old doc.
      await sealDoc({
        v: 3,
        shared_key_version: 2,
        pins: [{ bridge_id: first.bridge_id, key: k.b64, auth: APPROVAL_SECRET }],
      });

      await approve(0x64, "breq_other");

      expect((await pins()).map((p) => p.bridge_id)).not.toContain(first.bridge_id);
    });
  });

  describe("142: the server refuses a rotation over a bridge this page disconnected", () => {
    it("a stranger's row whose Disconnect hangs: told to disconnect it again", async () => {
      const note = await shared();
      const read = await transport.notes.readBody(note.note_id);
      server.injectBridge(bridgeKey(0x71).b64);
      let hang = true;
      intercept((method, path) => {
        if (hang && isDelete(method, path, "pair_injected")) noAnswer();
        return null;
      });
      await expect(transport.bridges.revoke("pair_injected")).rejects.toThrow();
      hang = false;
      expect(await listedRow("pair_injected")).toMatchObject({ revoke_unconfirmed: true });

      const refusal = (await transport.notes
        .patchBody(note.note_id, {
          body: "typed",
          opCount: read.opCount + 1,
          previousSnapshotId: read.snapshotId,
        })
        .catch((err) => err)) as Error;

      expect(refusal.message).toMatch(/Disconnect it again/);
      expect(refusal.message).toContain('"not yours" (XXXXX-XXXXX)');
      expect(row("pair_injected").wrapped).toBe("");
      expect(wrappedFor.map(b64)).not.toContain(bridgeKey(0x71).b64);

      await transport.bridges.revoke("pair_injected");
      expect(server.sharedKeyVersion()).toBe(2);
    });

    it("a rotation refused over some other bridge is still a stranger's message", async () => {
      await shared();
      const bridge = await approve(0x72, "breq_b");
      server.injectBridge(bridgeKey(0x73).b64);

      await expect(transport.bridges.revoke(bridge.bridge_id)).rejects.toThrow(/did not approve/);
    });
  });

  describe("a wrap goes only to the key on the pin", () => {
    it("a rotation wraps the pin's own key, though the row now lists another", async () => {
      await shared();
      const kept = await approve(0x81, "breq_kept");
      const other = await approve(0x82, "breq_other");
      const swapped = bridgeKey(0x83).b64;
      row(kept.bridge_id).public_key = swapped;
      wrappedFor.length = 0;

      await transport.bridges.revoke(other.bridge_id);

      expect(wrappedFor.map(b64)).toEqual([bridgeKey(0x81).b64]);
      expect(row(kept.bridge_id).shared_key_version).toBe(2);
      expect(await pinnedKeys()).toEqual([bridgeKey(0x81).b64]);
    });

    it("a revoke takes the pin off by id, though the row lists another key", async () => {
      await shared();
      const kept = await approve(0x84, "breq_kept");
      const victim = await approve(0x85, "breq_victim");
      row(victim.bridge_id).public_key = bridgeKey(0x84).b64;
      wrappedFor.length = 0;

      await transport.bridges.revoke(victim.bridge_id);

      expect(wrappedFor.map(b64)).toEqual([bridgeKey(0x84).b64]);
      expect(row(kept.bridge_id).shared_key_version).toBe(2);
      expect(row(victim.bridge_id).shared_key_version).toBe(1);
    });

    it("a pin whose row has gone is dropped by the rotation, not wrapped for", async () => {
      await shared();
      const kept = await approve(0x86, "breq_kept");
      const gone = await approve(0x87, "breq_gone");
      const other = await approve(0x88, "breq_other");
      row(gone.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
      wrappedFor.length = 0;

      await transport.bridges.revoke(other.bridge_id);

      expect(wrappedFor.map(b64)).toEqual([bridgeKey(0x86).b64]);
      expect(await pinnedKeys()).toEqual([bridgeKey(0x86).b64]);
      expect(row(kept.bridge_id).shared_key_version).toBe(2);
    });
  });

  describe("144: a pin write drops a pin whose row the server lists as revoked", () => {
    /** A bridge the server revoked by itself: this page never asked. */
    async function revokedByServer() {
      await shared();
      const gone = await approve(0x89, "breq_gone");
      row(gone.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
      return gone;
    }

    it("an approve of another bridge writes the pins without it", async () => {
      const gone = await revokedByServer();

      await approve(0x8a, "breq_next");

      expect((await pins()).map((p) => p.bridge_id)).not.toContain(gone.bridge_id);
    });

    it("listed as connected again later, the next rotation does not wrap for it", async () => {
      const gone = await revokedByServer();
      const next = await approve(0x8a, "breq_next");
      row(gone.bridge_id).revoked_at = null;
      wrappedFor.length = 0;

      await expect(transport.bridges.revoke(next.bridge_id)).rejects.toThrow(/did not approve/);

      expect(wrappedFor.map(b64)).not.toContain(bridgeKey(0x89).b64);
    });

    it("a list that cannot be read drops nothing and stops nothing", async () => {
      await shared();
      const kept = await approve(0x8b, "breq_kept");
      let failList = true;
      intercept((method, path) => (failList && isList(method, path) ? down() : null));
      const k = bridgeKey(0x8c);
      server.addBridgeRequest({
        request_id: "breq_new",
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: "breq_new",
      });
      const r = await transport.bridges.find(k.fingerprint);

      await transport.bridges.approve(r as NonNullable<typeof r>, APPROVAL_SECRET);
      failList = false;

      expect((await pins()).map((p) => p.bridge_id)).toContain(kept.bridge_id);
      expect(await pinnedKeys()).toContain(k.b64);
    });
  });

  describe("a bridges document from before pins", () => {
    async function oldDoc(keys: string[]) {
      await sealDoc({ v: 1, shared_key_version: 1, keys });
    }

    it("opens with no pins and its version kept: nothing is written until a pin write replaces it", async () => {
      await shared();
      const k = bridgeKey(0x91);
      const bridge = await approve(0x91, "breq_old");
      await oldDoc([k.b64]);
      const stored = server.docs.get("bridges");
      transport.lock();
      transport = await unlocked();

      const list = await transport.notes.list();

      expect(list).toHaveLength(1);
      expect(server.docs.get("bridges")).toEqual(stored);
      // Its bridge is a stranger to a rotation until it is disconnected.
      const other = await approve(0x92, "breq_new");
      expect((await pins()).map((p) => p.key)).toEqual([bridgeKey(0x92).b64]);
      await expect(transport.bridges.revoke(other.bridge_id)).rejects.toThrow(/did not approve/);
      expect(wrappedFor.map(b64).filter((pk) => pk === k.b64)).toHaveLength(1);

      await transport.bridges.revoke(bridge.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(row(bridge.bridge_id).shared_key_version).toBe(1);
    });

    it("still holds the floor it carried", async () => {
      await shared();
      const bridge = await approve(0x93, "breq_a");
      await transport.bridges.revoke(bridge.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      await oldDoc([]);
      transport.lock();
      transport = await unlocked();

      // O1 blocks shared writes only: the list still reads.
      expect(await transport.folders.dirs.list()).toEqual([]);
      await expect(transport.notes.createNote({ body: "n", path: "work/n" })).rejects.toThrow(
        /older/,
      );
    });
  });
  describe("146: a Disconnect the server ignores", () => {
    const keyOf = (fill: number) => bridgeKey(fill).b64;
    const wrappedForKey = (fill: number) => wrappedFor.some((pk) => b64(pk) === keyOf(fill));

    /** Answers a DELETE of `id` with `fail` for as long as `isOn()` says. */
    function deleteFails(id: string, fail: () => Response, isOn: () => boolean = () => true) {
      intercept((method, path) => (isOn() && isDelete(method, path, id) ? fail() : null));
    }

    it("T11: no answer to the DELETE, still listed: a shared write is refused and nobody is wrapped", async () => {
      const note = await shared();
      const x = await approve(0x31, "breq_x");
      const y = await approve(0x32, "breq_y");
      deleteFails(x.bridge_id, noAnswer);
      wrappedFor.length = 0;

      const revoked = await transport.bridges.revoke(x.bridge_id).catch((err: Error) => err);
      const refused = await transport.notes
        .createNote({ body: "new", path: "work/b" })
        .catch((err: Error) => err);

      expect(wrappedForKey(0x31)).toBe(false);
      expect(wrappedForKey(0x32)).toBe(false);
      expect(String(revoked)).toMatch(/Disconnect it again/);
      expect(String(refused)).toMatch(/Disconnect it again/);
      expect(row(x.bridge_id).shared_key_version).toBe(1);
      expect(row(y.bridge_id).shared_key_version).toBe(1);
      expect(server.sharedKeyVersion()).toBe(1);
      expect([...server.notes.keys()]).toEqual([note.note_id]);
      expect(await pinnedKeys()).toEqual([keyOf(0x32)]);
      expect(await listedRow(x.bridge_id)).toMatchObject({ revoke_unconfirmed: true });
    });

    it("T11b: the DELETE refused, still listed: the next rotation is refused and does not wrap for it", async () => {
      const x = await approve(0x33, "breq_x");
      const y = await approve(0x34, "breq_y");
      deleteFails(x.bridge_id, () => json(403, { code: "forbidden", message: "no" }));
      wrappedFor.length = 0;

      const revoked = await transport.bridges.revoke(x.bridge_id).catch((err: Error) => err);
      // Y's DELETE lands, which owes a rotation, and X is still listed.
      const next = await transport.bridges.revoke(y.bridge_id).catch((err: Error) => err);

      expect(wrappedForKey(0x33)).toBe(false);
      expect(String(revoked)).toMatch(/Disconnect it again/);
      expect(String(next)).toMatch(/Disconnect it again/);
      expect(row(y.bridge_id).revoked_at).not.toBeNull();
      expect(server.sharedKeyVersion()).toBe(1);
      expect(await pinnedKeys()).not.toContain(keyOf(0x33));
    });

    describe("160: a rotation queued before the click", () => {
      /** A rotation owed, with X still connected and pinned. */
      async function owedWithXConnected() {
        const note = await shared();
        const x = await approve(0x3a, "breq_x");
        const y = await approve(0x3b, "breq_y");
        let failing = true;
        intercept((method, path, body) =>
          failing && isBatch(method, path) && (body as { rotation?: unknown }).rotation
            ? down()
            : null,
        );
        await expect(transport.bridges.revoke(y.bridge_id)).rejects.toThrow(/did not finish/);
        expect(row(y.bridge_id).revoked_at).not.toBeNull();
        failing = false;
        wrappedFor.length = 0;
        return { note, x };
      }

      /** Hold the first request `matches` picks out until `release` is called. */
      function hold(matches: (method: string, path: string) => boolean) {
        const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
        const inner = spy.getMockImplementation();
        if (!inner) throw new Error("fake server not installed");
        let release = () => {};
        const gate = new Promise<void>((r) => {
          release = r;
        });
        let reached = false;
        spy.mockImplementation(async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (!reached && matches(init?.method ?? "GET", path)) {
            reached = true;
            await gate;
          }
          return inner(input, init);
        });
        return { release, wasReached: () => reached };
      }

      it("does not wrap for the bridge, tells the writer something true, and the Disconnect then runs", async () => {
        const { note, x } = await owedWithXConnected();
        const held = hold(isList);

        const queued = transport.notes.createNote({ body: "new", path: "work/b" });
        const answered = queued.catch((err: Error) => err);
        await vi.waitFor(() => expect(held.wasReached()).toBe(true));
        const clicked = transport.bridges.revoke(x.bridge_id);
        held.release();

        expect(String(await answered)).toMatch(/has to finish first/);
        await clicked;

        expect(wrappedForKey(0x3a)).toBe(false);
        expect(row(x.bridge_id).revoked_at).not.toBeNull();
        expect(server.sharedKeyVersion()).toBe(2);
        expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
        const made = await transport.notes.createNote({ body: "new", path: "work/b" });
        expect(server.notes.get(made.note_id)?.seal_key).toBe(2);
      });

      it("the same when the click comes while the rotation reads the documents, just before it wraps", async () => {
        const { x } = await owedWithXConnected();
        let reads = 0;
        const held = hold((method, path) => {
          if (method !== "GET" || !path.endsWith("/vault-docs")) return false;
          return ++reads === 2;
        });

        const answered = transport.notes
          .createNote({ body: "new", path: "work/b" })
          .catch((err: Error) => err);
        await vi.waitFor(() => expect(held.wasReached()).toBe(true));
        const clicked = transport.bridges.revoke(x.bridge_id);
        held.release();

        expect(String(await answered)).toMatch(/has to finish first/);
        await clicked;
        expect(wrappedForKey(0x3a)).toBe(false);
      });
    });

    it("a real failed DELETE, retried: it lands, the rotation leaves the bridge out, and shared writes go on", async () => {
      const note = await shared();
      const x = await approve(0x35, "breq_x");
      const y = await approve(0x36, "breq_y");
      let failing = true;
      deleteFails(x.bridge_id, down, () => failing);
      wrappedFor.length = 0;

      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow(/Disconnect it again/);
      await expect(transport.notes.createNote({ body: "new", path: "work/b" })).rejects.toThrow(
        /Disconnect it again/,
      );
      expect(wrappedFor).toHaveLength(0);

      failing = false;
      await transport.bridges.revoke(x.bridge_id);

      expect(row(x.bridge_id).revoked_at).not.toBeNull();
      expect(row(y.bridge_id).shared_key_version).toBe(2);
      expect(wrappedForKey(0x35)).toBe(false);
      expect(wrappedForKey(0x36)).toBe(true);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      const made = await transport.notes.createNote({ body: "new", path: "work/b" });
      expect(server.notes.get(made.note_id)?.seal_key).toBe(2);
      expect(await pinnedKeys()).toEqual([keyOf(0x36)]);
      expect((await listedRow(x.bridge_id))?.revoke_unconfirmed).toBeUndefined();
    });

    it("no answer and the DELETE lands later: the next shared write finds it gone and pays the rotation", async () => {
      const note = await shared();
      const x = await approve(0x37, "breq_x");
      let hang = true;
      deleteFails(x.bridge_id, noAnswer, () => hang);
      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow(/Disconnect it again/);
      hang = false;
      row(x.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
      wrappedFor.length = 0;

      const made = await transport.notes.createNote({ body: "new", path: "work/b" });

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      expect(server.notes.get(made.note_id)?.seal_key).toBe(2);
      expect(wrappedForKey(0x37)).toBe(false);
    });

    it("the DELETE and the list both fail: told the same, and a retry recovers", async () => {
      await shared();
      const x = await approve(0x38, "breq_x");
      let failing = true;
      intercept((method, path) =>
        failing && (isDelete(method, path, x.bridge_id) || isList(method, path)) ? down() : null,
      );
      wrappedFor.length = 0;

      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow(/Disconnect it again/);
      expect(wrappedFor).toHaveLength(0);

      failing = false;
      await transport.bridges.revoke(x.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrappedFor).toHaveLength(0);
    });

    it("the pin write refused: it stays pending, nobody is wrapped, and a retry recovers", async () => {
      await shared();
      const x = await approve(0x39, "breq_x");
      const y = await approve(0x3a, "breq_y");
      let refusing = true;
      intercept((method, path, body) =>
        refusing && isBatch(method, path) && (body as { docs?: unknown[] }).docs?.length
          ? json(403, { code: "forbidden", message: "no" })
          : null,
      );
      wrappedFor.length = 0;

      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow();
      await expect(transport.notes.createNote({ body: "new", path: "work/b" })).rejects.toThrow(
        /Disconnect it again/,
      );
      expect(wrappedForKey(0x39)).toBe(false);
      expect(await listedRow(x.bridge_id)).toMatchObject({ revoke_unconfirmed: true });

      refusing = false;
      await transport.bridges.revoke(x.bridge_id);
      expect(row(x.bridge_id).revoked_at).not.toBeNull();
      expect(row(y.bridge_id).shared_key_version).toBe(2);
      expect(wrappedForKey(0x39)).toBe(false);
      expect(await pinnedKeys()).toEqual([keyOf(0x3a)]);
    });

    it("a bridges document that will not open during the Disconnect: the key still gets no wrap once it opens", async () => {
      await shared();
      const x = await approve(0x3b, "breq_x");
      const stored = server.docs.get("bridges");
      if (!stored) throw new Error("no document");
      server.docs.set("bridges", { ...stored, payload: "bm90IGFuIGVudmVsb3Bl" });

      // 156: the DELETE goes anyway; the rotation waits for the document.
      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow(/Disconnected/);
      expect(row(x.bridge_id).revoked_at).not.toBeNull();

      server.docs.set("bridges", stored);
      wrappedFor.length = 0;
      await transport.notes.createNote({ body: "new", path: "work/b" });
      expect(server.sharedKeyVersion()).toBe(2);
      expect(wrappedForKey(0x3b)).toBe(false);
    });

    it("an approve of the same key while the Disconnect is pending is refused: no pin, no wrap", async () => {
      const x = await approve(0x3c, "breq_x");
      deleteFails(x.bridge_id, () => json(403, { code: "forbidden", message: "no" }));
      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow();
      wrappedFor.length = 0;

      await expect(approve(0x3c, "breq_again")).rejects.toThrow(/Disconnect it again/);

      expect(wrappedForKey(0x3c)).toBe(false);
      expect(await pinnedKeys()).not.toContain(keyOf(0x3c));
    });

    it("the person approving the bridge again after it went is what brings the key back", async () => {
      const x = await approve(0x3d, "breq_x");
      await transport.bridges.revoke(x.bridge_id);
      expect(await pinnedKeys()).toEqual([]);
      wrappedFor.length = 0;

      const again = await approve(0x3d, "breq_again");

      expect(again.bridge_id).not.toBe(x.bridge_id);
      expect(wrappedForKey(0x3d)).toBe(true);
      expect(await pinnedKeys()).toEqual([keyOf(0x3d)]);
    });

    for (const route of ["/vault-docs", "/account"]) {
      it(`the read before anything else fails (${route}): still recorded, and no wrap`, async () => {
        await shared();
        const x = await approve(0x51, "breq_x");
        const y = await approve(0x52, "breq_y");
        let failing = true;
        intercept((method, path) => {
          if (failing && method === "GET" && path.endsWith(route)) {
            failing = false;
            return down();
          }
          return null;
        });
        wrappedFor.length = 0;

        await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow(/Disconnect it again/);
        expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
        expect(await listedRow(x.bridge_id)).toMatchObject({ revoke_unconfirmed: true });

        const refused = await transport.notes
          .createNote({ body: "new", path: "work/b" })
          .catch((err: Error) => err);
        const other = await transport.bridges.revoke(y.bridge_id).catch((err: Error) => err);

        expect(wrappedForKey(0x51)).toBe(false);
        expect(String(refused)).toMatch(/Disconnect it again/);
        expect(String(other)).toMatch(/Disconnect it again/);

        await transport.bridges.revoke(x.bridge_id);
        expect(row(x.bridge_id).revoked_at).not.toBeNull();
        expect(server.sharedKeyVersion()).toBe(2);
        expect(wrappedForKey(0x51)).toBe(false);
      });
    }

    it("a lock during the read before anything else: still recorded, for its account", async () => {
      await shared();
      const x = await approve(0x53, "breq_x");
      let armed = true;
      intercept((method, path) => {
        if (armed && method === "GET" && path.endsWith("/vault-docs")) {
          armed = false;
          transport.lock();
          return down();
        }
        return null;
      });
      wrappedFor.length = 0;

      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow();
      await transport.unlock(SECRET);
      await transport.notes.list();

      await expect(transport.notes.createNote({ body: "new", path: "work/b" })).rejects.toThrow(
        /Disconnect it again/,
      );
      expect(wrappedForKey(0x53)).toBe(false);
      expect(await listedRow(x.bridge_id)).toMatchObject({ revoke_unconfirmed: true });
    });

    /** Approve `fill`, answered 503 and not landed, which leaves its pin. */
    async function pinWithNoRow(fill: number, id: string) {
      let failing = true;
      intercept((method, path) => {
        if (failing && method === "POST" && path.endsWith(`/requests/${id}/approve`)) {
          failing = false;
          return down();
        }
        return null;
      });
      await expect(approve(fill, id)).rejects.toThrow();
      const found = (await pins()).find((p) => p.key === keyOf(fill));
      if (!found) throw new Error("no pin");
      return found.bridge_id;
    }

    /** The same key offered again, spelt another way. The fingerprint still matches. */
    async function approveRespelt(fill: number, id: string) {
      const k = bridgeKey(fill);
      server.addBridgeRequest({
        request_id: id,
        public_key: `${k.b64}=`,
        fingerprint: k.fingerprint,
        label: id,
      });
      // Asked for directly: an earlier request for this key can still be there.
      const r = await transport.bridges.find(k.fingerprint);
      return transport.bridges.approve(
        {
          ...(r as NonNullable<typeof r>),
          request_id: id,
          public_key: `${k.b64}=`,
        },
        APPROVAL_SECRET,
      );
    }

    /** A row for an id the server has no business listing. */
    function listRow(id: string, fill: number) {
      const like = row(server.bridges[0]?.bridge_id ?? "");
      server.bridges.push({
        ...like,
        bridge_id: id,
        wrapped: "",
        public_key: keyOf(fill),
        revoked_at: null,
      });
    }

    it("the same key spelt another way is one key: a Disconnect takes both pins", async () => {
      await shared();
      const anchor = await approve(0x54, "breq_anchor");
      const a1 = await pinWithNoRow(0x55, "breq_a1");
      const a2 = await approveRespelt(0x55, "breq_a2");
      listRow(a1, 0x55);
      expect(row(anchor.bridge_id).revoked_at).toBeNull();
      wrappedFor.length = 0;

      await transport.bridges.revoke(a2.bridge_id).catch(() => undefined);
      await transport.bridges.revoke(anchor.bridge_id).catch(() => undefined);

      expect(wrappedForKey(0x55)).toBe(false);
      expect(await pinnedKeys()).not.toContain(keyOf(0x55));
      expect(await listedRow(a1)).toMatchObject({ revoke_unconfirmed: true });
    });

    it("the same key spelt another way is refused while its first pin is connected", async () => {
      await shared();
      await approve(0x56, "breq_first");
      wrappedFor.length = 0;

      await expect(approveRespelt(0x56, "breq_again")).rejects.toThrow(/already connected/);

      expect(wrappedFor).toHaveLength(0);
      expect(server.bridges.filter((b) => b.revoked_at === null)).toHaveLength(1);
    });

    it("a key is pinned in one spelling, whatever the request said", async () => {
      await shared();
      const a = await approveRespelt(0x57, "breq_a");

      expect(a.bridge_id).toBeTruthy();
      expect(await pinnedKeys()).toEqual([keyOf(0x57)]);
    });

    it("a document replayed at the click cannot hide another pin of the key", async () => {
      await shared();
      const other = await approve(0x58, "breq_other");
      const before = server.docs.get("bridges");
      if (!before) throw new Error("no document");
      const a1 = await pinWithNoRow(0x59, "breq_a1");
      const a2 = await approve(0x59, "breq_a2");
      const real = server.docs.get("bridges");
      if (!real) throw new Error("no document");
      listRow(a1, 0x59);
      // Older, and on the same shared key: nothing this page can tell from a read.
      server.docs.set("bridges", await reboundDoc(server, SECRET, "bridges", before, real.version));
      intercept((method, path) => {
        if (isDelete(method, path, a2.bridge_id)) server.docs.set("bridges", real);
        return null;
      });
      wrappedFor.length = 0;

      await transport.bridges.revoke(a2.bridge_id).catch(() => undefined);
      await transport.bridges.revoke(other.bridge_id).catch(() => undefined);

      expect(wrappedForKey(0x59)).toBe(false);
      expect(await listedRow(a1)).toMatchObject({ revoke_unconfirmed: true });
    });

    it("P1: a fresh page whose first read fails learns the key from the next document", async () => {
      await shared();
      await approve(0x71, "breq_anchor0");
      const c = await pinWithNoRow(0x72, "breq_c");
      const a = await approve(0x72, "breq_a");
      transport.lock();
      transport = await unlocked();
      let failing = true;
      intercept((method, path) => {
        if (failing && method === "GET" && path.endsWith("/vault-docs")) {
          failing = false;
          return down();
        }
        return null;
      });
      await expect(transport.bridges.revoke(a.bridge_id)).rejects.toThrow(/Disconnect it again/);
      row(a.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
      listRow(c, 0x72);
      wrappedFor.length = 0;

      await transport.notes.createNote({ body: "new", path: "work/b" }).catch(() => undefined);

      expect(wrappedForKey(0x72)).toBe(false);
      expect(await listedRow(c)).toMatchObject({ revoke_unconfirmed: true });
    });

    it("P6: a replay from the reload to the click cannot hide the other pin either", async () => {
      await shared();
      await approve(0x73, "breq_anchor1");
      const before = server.docs.get("bridges");
      if (!before) throw new Error("no document");
      const c = await pinWithNoRow(0x74, "breq_c");
      const a = await approve(0x74, "breq_a");
      const real = server.docs.get("bridges");
      if (!real) throw new Error("no document");
      server.docs.set("bridges", await reboundDoc(server, SECRET, "bridges", before, real.version));
      transport.lock();
      transport = await unlocked();
      listRow(c, 0x74);
      intercept((method, path) => {
        if (isDelete(method, path, a.bridge_id)) server.docs.set("bridges", real);
        return null;
      });
      wrappedFor.length = 0;

      await transport.bridges.revoke(a.bridge_id).catch(() => undefined);

      expect(wrappedForKey(0x74)).toBe(false);
    });

    /** Approved in tab A, disconnected and approved again in tab B. */
    async function reapprovedInAnotherTab(fill: number) {
      const tabB = await unlocked();
      const first = await approve(fill, "breq_first");
      await tabB.notes.list();
      await tabB.bridges.revoke(first.bridge_id);
      const again = await approveOn(tabB, fill, "breq_again");
      return { tabB, first, again };
    }

    it("P2: a stale row's click does not take the key the person approved again in another tab", async () => {
      await shared();
      const { tabB, first, again } = await reapprovedInAnotherTab(0x75);

      await transport.bridges.revoke(first.bridge_id);

      expect(await pinnedKeys()).toEqual([keyOf(0x75)]);
      expect(await listedRow(again.bridge_id)).not.toHaveProperty("revoke_unconfirmed");
      await transport.notes.createNote({ body: "new", path: "work/b" });
      tabB.lock();
    });

    it("the same, when this tab has already read the document with the new pin", async () => {
      await shared();
      const { tabB, first, again } = await reapprovedInAnotherTab(0x76);
      await transport.folders.dirs.create("somewhere");

      await transport.bridges.revoke(first.bridge_id);

      expect(await pinnedKeys()).toEqual([keyOf(0x76)]);
      expect(await listedRow(again.bridge_id)).not.toHaveProperty("revoke_unconfirmed");
      tabB.lock();
    });

    it("P2b: a Retry does not take it either", async () => {
      await shared();
      const first = await approve(0x77, "breq_first");
      let failing = true;
      intercept((method, path) => {
        if (failing && isDelete(method, path, first.bridge_id)) {
          row(first.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
          noAnswer();
        }
        if (failing && isList(method, path)) return down();
        return null;
      });
      await expect(transport.bridges.revoke(first.bridge_id)).rejects.toThrow(
        /Disconnect it again/,
      );
      failing = false;
      const tabB = await unlocked();
      await tabB.notes.list();
      const again = await approveOn(tabB, 0x77, "breq_again");

      await transport.bridges.revoke(first.bridge_id);

      expect(await pinnedKeys()).toEqual([keyOf(0x77)]);
      expect(await listedRow(again.bridge_id)).not.toHaveProperty("revoke_unconfirmed");
      tabB.lock();
    });

    it("a key respelt in a stored document is still one key", async () => {
      await shared();
      const anchor = await approve(0x78, "breq_anchor");
      const x = await approve(0x79, "breq_x");
      await sealDoc({
        v: 3,
        shared_key_version: 1,
        pins: [
          { bridge_id: anchor.bridge_id, key: keyOf(0x78), auth: APPROVAL_SECRET },
          { bridge_id: "pair_respelt", key: `${keyOf(0x79)}=`, auth: APPROVAL_SECRET },
          { bridge_id: x.bridge_id, key: keyOf(0x79), auth: APPROVAL_SECRET },
        ],
      });
      listRow("pair_respelt", 0x79);
      wrappedFor.length = 0;

      await transport.bridges.revoke(x.bridge_id).catch(() => undefined);

      expect(wrappedForKey(0x79)).toBe(false);
      expect(await listedRow("pair_respelt")).toMatchObject({ revoke_unconfirmed: true });
    });

    it("a Disconnect, then an approve, then a Disconnect of that: the key goes again", async () => {
      await shared();
      const x = await approve(0x5c, "breq_x");
      await transport.bridges.revoke(x.bridge_id);
      const again = await approve(0x5c, "breq_again");
      expect(await pinnedKeys()).toEqual([keyOf(0x5c)]);
      wrappedFor.length = 0;
      const y = await approve(0x5d, "breq_y");

      await transport.bridges.revoke(y.bridge_id);
      expect(wrappedForKey(0x5c)).toBe(true);
      expect(row(again.bridge_id).shared_key_version).toBe(server.sharedKeyVersion());

      wrappedFor.length = 0;
      await transport.bridges.revoke(again.bridge_id);
      expect(await pinnedKeys()).toEqual([]);
      expect(wrappedForKey(0x5c)).toBe(false);
    });

    it("private work goes on while it is pending", async () => {
      await shared();
      const x = await approve(0x3e, "breq_x");
      deleteFails(x.bridge_id, () => json(403, { code: "forbidden", message: "no" }));
      await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow();

      const note = await transport.notes.createNote({ body: "mine", path: "diary/a" });

      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
    });
  });

  describe("148: a write the server refuses while a rotation is owed", () => {
    it("T7: a rename of a shared note waits, and lands under the next key", async () => {
      const note = await shared();
      const x = await approve(0x41, "breq_x");
      // A revoke this page does not know of: another tab, or before a reload.
      row(x.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
      const meta = server.notes.get(note.note_id)?.meta;

      await transport.notes.updateMetadata(note.note_id, { path: "work/renamed" });

      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      expect(server.notes.get(note.note_id)?.meta).not.toBe(meta);
      expect(server.sharedKeyVersion()).toBe(2);
      const listed = (await transport.notes.list()).find((n) => n.note_id === note.note_id);
      expect(listed?.path).toBe("work/renamed");
      const sent = server.calls.filter(
        (c) => c.method === "POST" && c.path === "/notes/batch" && c.body?.rotation === undefined,
      );
      const landed = sent.at(-1)?.body as { notes: Array<{ seal_key?: number }> };
      expect(landed.notes.every((n) => n.seal_key === undefined || n.seal_key === 2)).toBe(true);
    });

    it("R4: a rules write waits, and its shared rules land under the next key", async () => {
      await shared();
      const x = await approve(0x42, "breq_x");
      row(x.bridge_id).revoked_at = "2026-11-04T00:00:00Z";

      await transport.folders.settings.set("more", "shared");

      expect(server.sharedKeyVersion()).toBe(2);
      const doc = server.docs.get("shared_rules");
      if (!doc) throw new Error("no shared rules");
      const key = await contentKey();
      expect(() =>
        decryptEnvelope(
          doc.payload,
          sharedKeyFor(key, 2),
          adForVaultDoc("shared_rules", doc.version),
        ),
      ).not.toThrow();
      expect(() =>
        decryptEnvelope(
          doc.payload,
          sharedKeyFor(key, 1),
          adForVaultDoc("shared_rules", doc.version),
        ),
      ).toThrow();
    });

    it("an un-share does not wait: it lands first time, with no rotation, though none can land", async () => {
      const note = await shared();
      const x = await approve(0x43, "breq_x");
      row(x.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
      // This page has not heard of the revoke, and a stranger's row stops any rotation.
      server.injectBridge(bridgeKey(0x44).b64);

      await transport.folders.settings.set("work", null);

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.sharedKeyVersion()).toBe(1);
    });

    it("trusted to shared does not wait either, and the rotation writes the rules it skipped", async () => {
      await transport.folders.settings.set("work", "trusted");
      const x = await approve(0x45, "breq_x");
      row(x.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
      server.injectBridge(bridgeKey(0x46).b64);

      await transport.folders.settings.set("work", "shared");

      expect(server.sharedKeyVersion()).toBe(1);

      // The stranger goes, and the next shared write pays the rotation.
      server.bridges.splice(
        server.bridges.findIndex((b) => b.bridge_id === "pair_injected"),
        1,
      );
      await transport.notes.createNote({ body: "new", path: "work/b" });

      expect(server.sharedKeyVersion()).toBe(2);
      const doc = server.docs.get("shared_rules");
      if (!doc) throw new Error("no shared rules");
      const rules = decodeRules(
        decryptEnvelope(
          doc.payload,
          sharedKeyFor(await contentKey(), 2),
          adForVaultDoc("shared_rules", doc.version),
        ),
      );
      expect(rules).toEqual([expect.objectContaining({ folder_path: "work", access: "shared" })]);
    });

    it("the news of a debt costs no try: a rotation and a stale read after it still land", async () => {
      const note = await shared();
      const x = await approve(0x47, "breq_x");
      row(x.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
      let stale = true;
      intercept((method, path, body) => {
        const b = body as { rotation?: unknown; notes?: unknown[] };
        if (
          stale &&
          isBatch(method, path) &&
          b.rotation === undefined &&
          server.sharedKeyVersion() === 2
        ) {
          stale = false;
          return json(409, {
            code: "conflict",
            message: "the vault changed since it was read",
            details: { notes: [], docs: [] },
          });
        }
        return null;
      });

      await transport.notes.updateMetadata(note.note_id, { path: "work/renamed" });

      const listed = (await transport.notes.list()).find((n) => n.note_id === note.note_id);
      expect(listed?.path).toBe("work/renamed");
    });
  });
});
