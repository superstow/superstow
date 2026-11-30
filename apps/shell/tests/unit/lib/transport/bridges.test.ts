/**
 * The web transport's side of bridges, by what a person does with one: share a
 * folder, approve a bridge by its code, see it listed, the pins that name it, the
 * shared key's rotation, and disconnecting or denying it.
 *
 * The sealed `bridges` document pins each approved bridge by id and by the key
 * this page approved, and a key is only ever taken from there. Every wrap made
 * here is recorded, so a test can say whom it went to.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Proposal } from "@/lib/api/types";
import { normaliseCode } from "@/lib/bridge-approval";
import {
  adForProposal,
  adForVaultDoc,
  decryptEnvelope,
  encryptEnvelope,
  sharedKeyFor,
} from "@/lib/crypto";
import { type BridgePin, decodeBridges, decodeRules } from "@/lib/folders/vault-docs";
import { TransportLockedError } from "@/lib/transport/errors";
import type { Transport } from "@/lib/transport/types";
import { asAnotherDevice } from "../../../support/web-locks";
import { APPROVAL_SECRET, type FakeServer, installFakeServer, reboundDoc } from "./fake-server";
import {
  approveBridge,
  bridgeKey,
  contentKey,
  intercept,
  json,
  TEST_KDF as KDF,
  TEST_SECRET as SECRET,
  unlockedHttpTransport as unlocked,
} from "./harness";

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

const b64 = (pk: Uint8Array) =>
  btoa(String.fromCharCode(...pk))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** A payload no key opens. */
const NOT_AN_ENVELOPE = "bm90IGFuIGVudmVsb3Bl";

const down = () => json(503, { code: "unavailable", message: "down" });
const rotationOwed = () =>
  json(409, { code: "conflict", message: "rotate first", details: { rotation_owed: true } });

const noAnswer = (): never => {
  throw new TypeError("Failed to fetch");
};
const isDelete = (method: string, path: string, id: string) =>
  method === "DELETE" && path.endsWith(`/bridges/${id}`);
const isList = (method: string, path: string) => method === "GET" && path.endsWith("/bridges");
const isBatch = (method: string, path: string) =>
  method === "POST" && path.endsWith("/notes/batch");

describe("bridges in the web transport", () => {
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

  const approveOn = (t: Transport, fill: number, id: string) => approveBridge(server, t, fill, id);
  const approve = (fill: number, id: string) => approveOn(transport, fill, id);

  /** A bridge with `bridgeKey(fill)` asks to connect as `id`. */
  function ask(fill: number, id: string, label = id) {
    const k = bridgeKey(fill);
    server.addBridgeRequest({
      request_id: id,
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label,
    });
    return k;
  }

  /** The same request, found by its code, with the key it asked with. */
  async function waiting(fill: number, id: string, label = id) {
    const k = ask(fill, id, label);
    const request = await transport.bridges.find(k.fingerprint);
    if (!request) throw new Error("no request");
    return { request, k };
  }

  /** The bridges document as stored. */
  async function pins(): Promise<ReadonlyArray<BridgePin>> {
    const doc = server.docs.get("bridges");
    if (!doc) return [];
    return decodeBridges(
      decryptEnvelope(doc.payload, await contentKey(server), adForVaultDoc("bridges", doc.version)),
    ).pins;
  }
  const pinnedKeys = async () => (await pins()).map((p) => p.key);

  async function sealDoc(value: unknown) {
    const doc = server.docs.get("bridges");
    server.docs.set("bridges", {
      payload: encryptEnvelope(
        new TextEncoder().encode(JSON.stringify(value)),
        await contentKey(server),
        adForVaultDoc("bridges", doc?.version ?? 1),
      ),
      version: doc?.version ?? 1,
    });
  }

  /** The server's row for bridge `id`. */
  const row = (id: string) => {
    const found = server.bridges.find((b) => b.bridge_id === id);
    if (!found) throw new Error(`no row ${id}`);
    return found;
  };

  const listedRow = async (id: string) =>
    (await transport.bridges.list()).find((b) => b.bridge_id === id);

  /** A shared folder `work` with one note in it. */
  async function shared() {
    await transport.folders.settings.set("work", "shared");
    return transport.notes.createNote({ body: "x", path: "work/a" });
  }

  const sealedUnderOne = () => [...server.notes.values()].filter((n) => n.seal_key === 1);

  const acceptKeys = () =>
    server.calls
      .filter((c) => c.path === "/proposals/prop_1/accept")
      .map((c) => (c.body?.materialized_snapshot as { seal_key: number }).seal_key);

  /** The shared key each save or accept of `noteId` sealed under, since call `from`. */
  const sealedSince = (from: number, noteId: string) =>
    server.calls
      .slice(from)
      .filter((c) => c.path === `/notes/${noteId}` || c.path === "/proposals/prop_1/accept")
      .filter((c) => c.method !== "GET")
      .map(
        (c) =>
          ((c.body?.snapshot ?? c.body?.materialized_snapshot) as { seal_key: number }).seal_key,
      );

  function editProposal(targetId: string, body: string, key: Uint8Array): Proposal {
    return {
      proposal_id: "prop_1",
      target_note_id: targetId,
      pairing_id: "pair_1",
      nonce: "",
      associated_data: "",
      status: "pending",
      created_at: "2026-10-08T00:00:00Z",
      resolved_at: null,
      resolution_reason_ciphertext: null,
      body_ciphertext: encryptEnvelope(
        new TextEncoder().encode(body),
        key,
        adForProposal("prop_1", "pair_1"),
      ),
    } as unknown as Proposal;
  }

  /** Every `shared_rules` payload sent since `from` that opens under shared key `version`. */
  function sharedRulesUnder(key: Uint8Array, version: number, from: number): string[] {
    const sharedKey = sharedKeyFor(key, version);
    return server.calls.slice(from).flatMap((c) => {
      if (c.path !== "/notes/batch") return [];
      const docs = (c.body?.docs ?? []) as ReadonlyArray<{ name: string; payload: string }>;
      return docs
        .filter((d) => d.name === "shared_rules")
        .filter((d) => {
          try {
            decryptEnvelope(
              d.payload,
              sharedKey,
              adForVaultDoc(
                "shared_rules",
                (d as unknown as { expected_version: number }).expected_version + 1,
              ),
            );
            return true;
          } catch {
            return false;
          }
        })
        .map((d) => d.payload);
    });
  }

  /** The next rotation batch is answered 500, once. */
  function failRotationOnce() {
    let failRotation = true;
    intercept((method, path, body) => {
      if (!isBatch(method, path)) return null;
      if ((body as { rotation?: unknown }).rotation !== undefined && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
  }

  describe("share: a note's key follows its folder", () => {
    it("moves a note to the shared key when it is shared, and back when it is not", async () => {
      const note = await transport.notes.createNote({
        body: "agents may read this",
        path: "work/plan",
      });
      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
      const before = server.notes.get(note.note_id)?.snapshot.payload;

      await transport.folders.settings.set("work", "shared");
      const moved = server.notes.get(note.note_id);
      expect(moved?.access).toBe("shared");
      expect(moved?.seal_key).toBe(1);
      expect(moved?.snapshot.seal_key).toBe(1);
      expect(moved?.snapshot.payload).not.toBe(before);
      // Still readable here, from the head sealed under the shared key.
      expect((await transport.notes.readBody(note.note_id)).body).toBe("agents may read this");

      await transport.folders.settings.set("work", null);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
      expect((await transport.notes.readBody(note.note_id)).body).toBe("agents may read this");
      expect(server.stored()).not.toContain("agents may read");
    });

    it("publishes the rules bridges may see, sealed, whenever the rules change", async () => {
      await transport.folders.settings.set("capture", "trusted");
      expect(server.docs.get("shared_rules")?.version).toBe(1);
      expect(server.stored()).not.toContain("capture");
    });
  });

  describe("approve", () => {
    it("reads codes the way people type them", () => {
      expect(normaliseCode("kg48s 00qzx")).toBe("KG48S-00QZX");
      expect(normaliseCode("KG48S-OOQZX")).toBe("KG48S-00QZX");
      expect(normaliseCode("too short")).toBeNull();
    });

    it("finds a bridge by its code, and refuses one whose key does not match it", async () => {
      const real = ask(0x11, "breq_a", "laptop");
      const other = bridgeKey(0x22);
      // A server that relays its own key under the real bridge's code.
      server.addBridgeRequest({
        request_id: "breq_b",
        public_key: other.b64,
        fingerprint: real.fingerprint,
        label: "laptop",
      });

      const typed = real.fingerprint.toLowerCase().replace("-", " ");
      const found = await transport.bridges.find(typed);
      expect(found?.request_id).toBe("breq_a");

      const bridge = await transport.bridges.approve(
        found as NonNullable<typeof found>,
        APPROVAL_SECRET,
      );
      expect(bridge.fingerprint).toBe(real.fingerprint);
      // The review card names a proposal's bridge by the code Settings lists it by.
      const [listed] = await transport.bridges.list();
      const [pairing] = await transport.pairings.list();
      expect(pairing?.fingerprint).toBe(listed?.fingerprint);
      expect(pairing?.fingerprint).toBe(real.fingerprint);
      const stored = server.bridges[0];
      expect(stored?.wrapped.split(".")).toHaveLength(2);

      await expect(
        transport.bridges.approve(
          {
            request_id: "breq_b",
            public_key: other.b64,
            fingerprint: real.fingerprint,
            label: "x",
            created_at: "",
            expires_at: "",
            source_ip: null,
            from_this_address: false,
          },
          APPROVAL_SECRET,
        ),
      ).rejects.toThrow(/does not match/);
    });

    it("an approve for a request no longer waiting says to start the bridge again", async () => {
      const { request } = await waiting(0xd3, "breq_stale", "laptop");
      // Approved from another tab, or expired, while this page showed it.
      intercept((method, path) =>
        method === "POST" && path.endsWith("/breq_stale/approve")
          ? json(404, { code: "not_found", message: "no such request" })
          : null,
      );

      const refused = await transport.bridges
        .approve(request, APPROVAL_SECRET)
        .catch((e: Error) => e);

      expect(String(refused)).toMatch(/no longer waiting/);
      expect(String(refused)).toMatch(/start the bridge again/i);
      expect(String(refused)).not.toMatch(/no such request/);
    });

    describe("the fake against the real server", () => {
      it("an approve checks the id before anything else", async () => {
        const res = await fetch("https://x/api/v1/bridges/requests/nope/approve", {
          method: "POST",
          body: JSON.stringify({
            bridge_id: "bad",
            wrapped_shared_key: "w",
            shared_key_version: 99,
          }),
        });
        expect(res.status).toBe(400);
      });
    });

    describe("246: an approve answered 404 after an earlier try from this page got no answer", () => {
      /** The first try is answered 503 without landing; the retry lands it late, then
       *  is answered 404 because the request is no longer waiting. */
      async function earlierTryLandsLate(fill: number, id: string) {
        const { request } = await waiting(fill, id);
        const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
        const inner = spy.getMockImplementation();
        if (!inner) throw new Error("fake server not installed");
        let first: { url: string; init: RequestInit } | null = null;
        spy.mockImplementation(async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (init?.method !== "POST" || !path.endsWith(`/${id}/approve`)) {
            return inner(input, init);
          }
          if (first === null) {
            first = { url: String(input), init };
            return json(503, { code: "unavailable", message: "down" });
          }
          await inner(first.url, first.init);
          return json(404, { code: "not_found", message: "no such request" });
        });
        await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();
        const firstId = JSON.parse(String((first as { init: RequestInit } | null)?.init.body))
          .bridge_id as string;
        return { request, firstId, inner, spy };
      }

      it("the earlier try connected it: the approve says so rather than nothing was shared", async () => {
        const { request, firstId } = await earlierTryLandsLate(0x6b, "breq_h");

        const outcome = await transport.bridges
          .approve(request, APPROVAL_SECRET)
          .catch((e: Error) => e);

        expect(String(outcome)).not.toMatch(/Nothing was shared/);
        expect(outcome).toMatchObject({ bridge_id: firstId, revoked_at: null });
        // Its pin stays, so the next rotation wraps for it.
        await transport.bridges.revoke((await approve(0x6c, "breq_other")).bridge_id);
        expect(server.bridges.find((b) => b.bridge_id === firstId)?.shared_key_version).toBe(2);
      });

      it("the list cannot be read: it does not claim nothing was shared", async () => {
        const { request, spy } = await earlierTryLandsLate(0x6d, "breq_i");
        const before = spy.getMockImplementation();
        if (!before) throw new Error("no fetch");
        let answered = false;
        spy.mockImplementation(async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (answered && (init?.method ?? "GET") === "GET" && path.endsWith("/bridges")) {
            throw new TypeError("Failed to fetch");
          }
          const res = await before(input, init);
          if (path.endsWith("/breq_i/approve")) answered = true;
          return res;
        });

        const refused = await transport.bridges
          .approve(request, APPROVAL_SECRET)
          .catch((e: Error) => e);

        expect(String(refused)).not.toMatch(/Nothing was shared/);
        expect(String(refused)).toMatch(/earlier try .* may have connected/);
        expect(String(refused)).toMatch(/Settings, Agents/);
      });
    });

    describe("an approve with no answer that lands during a second try", () => {
      it("the second try's refusal leaves the first pin, and rotations keep the bridge", async () => {
        await shared();
        const { request, k } = await waiting(0x53, "breq_h", "h");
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
        await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();

        // 246: refused as no longer waiting, the second try finds the first one landed.
        const second = await transport.bridges.approve(request, APPROVAL_SECRET);

        const connected = server.bridges.find((b) => b.public_key === k.b64);
        if (!connected) throw new Error("the first approve did not land");
        expect(second.bridge_id).toBe(connected.bridge_id);
        expect((await pins()).map((p) => p.bridge_id)).toContain(connected.bridge_id);
        const other = await approve(0x54, "breq_other");
        await transport.bridges.revoke(other.bridge_id);
        expect(connected.shared_key_version).toBe(2);
      });
    });

    describe("W2: an approve the server refuses", () => {
      it("takes its pin back, so a server that lists it after all gets no wrap", async () => {
        await shared();
        const other = await approve(0x51, "breq_other");
        const { request, k } = await waiting(0x52, "breq_stale", "stale");
        let sent: string | undefined;
        intercept((method, path, body) => {
          if (method === "POST" && path.endsWith("/approve")) {
            sent = (body as { bridge_id?: string }).bridge_id;
            return json(404, { code: "not_found", message: "no such request" });
          }
          return null;
        });

        await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();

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
        const { request, k } = await waiting(0x56, "breq_r", "r");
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

        await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow(/older/);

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
        const { request, k } = await waiting(0x58, "breq_p", "p");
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
        await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();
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

    describe("again, after a Disconnect", () => {
      it("re-approves a bridge after a revoke", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const first = await approve(0xb1, "breq_a");
        await transport.bridges.revoke(first.bridge_id);
        const second = await approve(0xb2, "breq_b");
        expect(
          server.bridges.find((b) => b.bridge_id === second.bridge_id)?.shared_key_version,
        ).toBe(2);
        const note = await transport.notes.createNote({ body: "y", path: "more/b" });
        await transport.folders.settings.set("more", "shared");
        expect(server.notes.get(note.note_id)).toMatchObject({ access: "shared", seal_key: 2 });
      });

      it("a bridge re-approved with the key it had before gets later rotations", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const other = await approve(0x61, "breq_a");
        const first = await approve(0x62, "breq_k");
        await transport.bridges.revoke(first.bridge_id);
        const again = await approve(0x62, "breq_k2");

        await transport.bridges.revoke(other.bridge_id);

        expect(server.sharedKeyVersion()).toBe(3);
        expect(
          server.bridges.find((b) => b.bridge_id === again.bridge_id)?.shared_key_version,
        ).toBe(3);
      });
    });
  });

  describe("list", () => {
    it("stores a bridge under the name given at approval, and renames it", async () => {
      const { request: r } = await waiting(0x31, "breq_named", "bridge on laptop");
      const bridge = await transport.bridges.approve(r, APPROVAL_SECRET, "work laptop");
      expect(bridge.label).toBe("work laptop");
      expect((await transport.bridges.list()).map((b) => b.label)).toEqual(["work laptop"]);

      const wrapBefore = server.bridges[0]?.wrapped;
      const renamed = await transport.bridges.rename(bridge.bridge_id, "desk");
      expect(renamed.label).toBe("desk");
      expect((await transport.bridges.list()).map((b) => b.label)).toEqual(["desk"]);
      // A name is plain text the server keeps: renaming seals nothing.
      expect(server.bridges[0]?.wrapped).toBe(wrapBefore);
      expect(server.sharedKeyVersion()).toBe(1);
    });

    it("without a name, a bridge keeps the label it asked with", async () => {
      const bridge = await approve(0x32, "breq_unnamed");
      expect(bridge.label).toBe("breq_unnamed");
    });

    it("names a bridge it did not approve as the Agents card shows it, not by its id", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const first = await approve(0x43, "breq_x");
      server.injectBridge(bridgeKey(0x44).b64);

      const refused = await transport.bridges.revoke(first.bridge_id).catch((e: Error) => e);

      expect(String(refused)).toContain('"not yours" (XXXXX-XXXXX)');
      expect(String(refused)).not.toContain("pair_injected");
    });

    it("names the bridge whose disconnect did not finish as the Agents card shows it", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await approve(0xc7, "breq_a");
      const gone = await approve(0xc8, "breq_b");
      const other = await approve(0xc9, "breq_c");
      intercept((method, path) =>
        method === "DELETE" && path.endsWith(`/${gone.bridge_id}`)
          ? json(500, { code: "internal", message: "down" })
          : null,
      );
      const first = await transport.bridges.revoke(gone.bridge_id).catch((e: Error) => e);
      // Disconnecting another one lands, and the key cannot move past the first.
      const second = await transport.bridges.revoke(other.bridge_id).catch((e: Error) => e);

      for (const refused of [first, second]) {
        expect(String(refused)).toMatch(/Disconnect it again/);
        expect(String(refused)).toContain(`"breq_b" (${gone.fingerprint})`);
        expect(String(refused)).not.toContain(gone.bridge_id);
      }
      expect(String(second)).not.toContain('"breq_c"');
    });
  });

  describe("pin", () => {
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
        const { request: req, k } = await waiting(0x44, "breq_k", "k");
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
        const { request: r, k } = await waiting(0x8c, "breq_new");

        await transport.bridges.approve(r, APPROVAL_SECRET);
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

    describe("a revoked bridge's key is not pinned again", () => {
      /** The DELETE of `victim` is answered 204 and never reaches the server, the first
       *  rotation is answered 500, and once the returned function is called the next
       *  batch that is not a rotation is told one is owed. */
      function deleteSkippedRotationFails(victim: string): () => void {
        let failRotation = true;
        let owe = false;
        intercept((method, path, body) => {
          if (method === "DELETE" && path.endsWith(`/${victim}`)) {
            return new Response(null, { status: 204 });
          }
          if (!isBatch(method, path)) return null;
          const rotating = (body as { rotation?: unknown }).rotation !== undefined;
          if (rotating && failRotation) {
            failRotation = false;
            return json(500, { code: "internal", message: "down" });
          }
          if (!rotating && owe) {
            owe = false;
            return rotationOwed();
          }
          return null;
        });
        return () => {
          owe = true;
        };
      }

      /** Revoke `victim` with the DELETE answered but the rotation failing once,
       *  then serve the pins from before the unpin again, at the same version. */
      async function revokeThenReplayPins(victim: string): Promise<{ oweRotation: () => void }> {
        // This server goes on listing the revoked bridge, so it cannot also insist
        // that a rotation wraps for every bridge it lists.
        server.requireExactBridges(false);
        const beforeUnpin = server.docs.get("bridges");
        if (!beforeUnpin) throw new Error("no bridges document");
        const oweRotation = deleteSkippedRotationFails(victim);
        await expect(transport.bridges.revoke(victim)).rejects.toThrow(/did not finish/);
        const current = server.docs.get("bridges");
        server.docs.set(
          "bridges",
          await reboundDoc(server, SECRET, "bridges", beforeUnpin, current?.version ?? 1),
        );
        return { oweRotation };
      }

      it("a failed rotation then a replayed bridges document does not re-pin the revoked key", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x61, "breq_a");
        const victim = await approve(0x62, "breq_b");
        const beforeUnpin = server.docs.get("bridges");
        if (!beforeUnpin) throw new Error("no bridges document");
        const oweRotation = deleteSkippedRotationFails(victim.bridge_id);
        const wrapped = server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped;

        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
        // The pins from before the unpin, at the same key version, served again.
        const current = server.docs.get("bridges");
        server.docs.set(
          "bridges",
          await reboundDoc(server, SECRET, "bridges", beforeUnpin, current?.version ?? 1),
        );
        oweRotation();
        await transport.folders.settings.set("later", "shared").catch(() => undefined);

        expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped).toBe(wrapped);
      });

      it("after a reload, a replayed bridges document does not re-pin a revoked key", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x71, "breq_a");
        const victim = await approve(0x72, "breq_b");
        const beforeRevoke = server.docs.get("bridges");
        if (!beforeRevoke) throw new Error("no bridges document");
        await transport.bridges.revoke(victim.bridge_id);
        expect(server.sharedKeyVersion()).toBe(2);
        // The server serves the document from before the revoke, still reports
        // version 2, lists the revoked bridge as active and says a rotation is owed.
        server.docs.set("bridges", { ...beforeRevoke });
        const revoked = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
        if (!revoked) throw new Error("bridge missing");
        revoked.revoked_at = null;
        const wrapBefore = revoked.wrapped;
        let owe = true;
        intercept((method, path) => {
          if (owe && isBatch(method, path)) {
            owe = false;
            return rotationOwed();
          }
          return null;
        });

        transport.lock();
        transport = await unlocked();
        await transport.folders.settings.set("later", "shared").catch(() => undefined);

        expect(revoked.wrapped).toBe(wrapBefore);
      });

      it("drops a key the server revoked itself at the next rotation", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const first = await approve(0xd1, "breq_a");
        const expired = await approve(0xd2, "breq_b");
        const third = await approve(0xd3, "breq_c");
        const b = server.bridges.find((x) => x.bridge_id === expired.bridge_id);
        if (!b) throw new Error("bridge missing");
        b.revoked_at = "2026-10-10T00:00:00Z";
        const wrapped = b.wrapped;

        await transport.bridges.revoke(first.bridge_id);
        expect(server.sharedKeyVersion()).toBe(2);
        expect(b.wrapped).toBe(wrapped);

        // Later the server lists it as active again: it has no pin now.
        b.revoked_at = null;
        await expect(transport.bridges.revoke(third.bridge_id)).rejects.toThrow(/did not approve/);

        expect(b.wrapped).toBe(wrapped);
      });

      it("a second revoke whose DELETE fails does not put back a key revoked earlier", async () => {
        // This server goes on listing a revoked bridge, so it cannot also insist
        // that a rotation wraps for every bridge it lists.
        server.requireExactBridges(false);
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.notes.createNote({ body: "y", path: "more/b" });
        await transport.folders.settings.set("work", "shared");
        const victim = await approve(0xe1, "breq_a");
        await approve(0xe2, "breq_b");
        await transport.bridges.revoke(victim.bridge_id);
        const b = server.bridges.find((x) => x.bridge_id === victim.bridge_id);
        if (!b) throw new Error("bridge missing");
        const wrapped = b.wrapped;
        // The server lists it as connected again and fails the second revoke.
        b.revoked_at = null;
        intercept((method, path) =>
          method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)
            ? json(500, { code: "internal", message: "down" })
            : null,
        );
        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );

        await expect(transport.folders.settings.set("more", "shared")).rejects.toThrow(
          /Disconnect it again/,
        );

        expect(server.sharedKeyVersion()).toBe(2);
        expect(b.wrapped).toBe(wrapped);
      });

      it("a second revoke of a key revoked earlier has no pin to write, and still leaves it out", async () => {
        // This server goes on listing a revoked bridge, so it cannot also insist
        // that a rotation wraps for every bridge it lists.
        server.requireExactBridges(false);
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.notes.createNote({ body: "y", path: "more/b" });
        await transport.folders.settings.set("work", "shared");
        const victim = await approve(0xe3, "breq_a");
        await approve(0xe4, "breq_b");
        const captured = server.docs.get("bridges");
        if (!captured) throw new Error("no bridges document");
        failRotationOnce();
        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
        const b = server.bridges.find((x) => x.bridge_id === victim.bridge_id);
        if (!b) throw new Error("bridge missing");
        const wrapped = b.wrapped;
        // The server lists it again and serves the pins from before the unpin,
        // at the same key version.
        b.revoked_at = null;
        const current = server.docs.get("bridges");
        server.docs.set(
          "bridges",
          await reboundDoc(server, SECRET, "bridges", captured, current?.version ?? 0),
        );

        await transport.bridges.revoke(victim.bridge_id);
        await transport.folders.settings.set("more", "shared");

        expect(server.sharedKeyVersion()).toBe(2);
        expect(b.wrapped).toBe(wrapped);
      });

      it("drops a revoked bridge's key at the next rotation when its revoke landed after the re-pin", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const other = await approve(0x91, "breq_a");
        const victim = await approve(0x92, "breq_b");
        let failDelete = true;
        intercept((method, path) => {
          if (failDelete && method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)) {
            failDelete = false;
            return json(503, { code: "unavailable", message: "down" });
          }
          return null;
        });
        // The server still lists the bridge as connected, so its pin goes back on
        // the list; the revoke lands afterwards.
        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow();
        const revoked = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
        if (!revoked) throw new Error("bridge missing");
        expect(revoked.revoked_at).toBeNull();
        revoked.revoked_at = "2026-10-10T00:00:00Z";
        const wrapBefore = revoked.wrapped;

        // A reload forgets the revoke; the next rotation drops the pin it lists as gone.
        transport.lock();
        transport = await unlocked();
        const third = await approve(0x93, "breq_c");
        await transport.bridges.revoke(other.bridge_id);
        expect(revoked.wrapped).toBe(wrapBefore);

        // Later the server lists the revoked bridge as active: it has no pin now.
        revoked.revoked_at = null;
        await expect(transport.bridges.revoke(third.bridge_id)).rejects.toThrow(/did not approve/);

        expect(revoked.wrapped).toBe(wrapBefore);
      });

      it("a revoked bridge's key stays unpinned after a lock, though the rotation failed", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x71, "breq_a");
        const victim = await approve(0x72, "breq_b");
        const oweRotation = deleteSkippedRotationFails(victim.bridge_id);
        // The rotation would rewrite the pins itself; only the unpin is left.
        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
        const wrapped = server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped;
        transport.lock();
        transport = await unlocked();
        await transport.notes.list();

        oweRotation();
        await transport.folders.settings.set("later", "shared").catch(() => undefined);

        expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped).toBe(wrapped);
      });

      it("a revoked bridge's key listed under another id gets no wrap", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x61, "breq_a");
        const victim = await approve(0x62, "breq_b");
        const wrappedTo: string[] = [];
        intercept((method, path, body) => {
          if (method === "GET" && path.endsWith("/bridges")) {
            const all = server.bridges.map((b) => ({ ...b, created_at: "", last_used_at: null }));
            return json(
              200,
              all.map((b) =>
                b.bridge_id === victim.bridge_id
                  ? { ...b, bridge_id: "pair_evil", revoked_at: null }
                  : b,
              ),
            );
          }
          if (isBatch(method, path)) {
            const r = (body as { rotation?: { wraps: Array<{ pairing_id: string }> } }).rotation;
            for (const w of r?.wraps ?? []) wrappedTo.push(w.pairing_id);
          }
          return null;
        });

        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not approve/);

        expect(wrappedTo).not.toContain("pair_evil");
      });

      it("an approve does not write back a revoked key the server served again", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x61, "breq_a");
        const victim = await approve(0x62, "breq_b");
        const wrapped = server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped;
        const replay = await revokeThenReplayPins(victim.bridge_id);

        await approve(0x63, "breq_c");
        transport.lock();
        transport = await unlocked();
        replay.oweRotation();
        await transport.folders.settings.set("later", "shared").catch(() => undefined);

        expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped).toBe(wrapped);
      });

      it("remembers a revoke across a lock in the same page", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x61, "breq_a");
        const victim = await approve(0x62, "breq_b");
        const wrapped = server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped;
        const replay = await revokeThenReplayPins(victim.bridge_id);

        transport.lock();
        await transport.unlock(SECRET);
        replay.oweRotation();
        await transport.folders.settings.set("later", "shared").catch(() => undefined);

        expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped).toBe(wrapped);
      });
    });
  });

  describe("rotate", () => {
    it("rotates the shared key on revoke: every shared note re-sealed, the rest re-wrapped", async () => {
      const note = await transport.notes.createNote({ body: "shared body", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await approve(0x31, "breq_1");
      await approve(0x32, "breq_2");
      const [first, second] = server.bridges;
      const secondWrapBefore = second?.wrapped;

      await transport.bridges.revoke(first?.bridge_id ?? "");

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
      expect(second?.shared_key_version).toBe(2);
      expect(second?.wrapped).not.toBe(secondWrapBefore);
      expect((await transport.notes.readBody(note.note_id)).body).toBe("shared body");
    });

    it("revoke never wraps the next key for the bridge it revoked", async () => {
      // This server goes on listing a revoked bridge, so it cannot also insist
      // that a rotation wraps for every bridge it lists.
      server.requireExactBridges(false);
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const kept = await approve(0x61, "breq_a");
      const victim = await approve(0x62, "breq_b");
      // The server answers the revoke but keeps listing the bridge as active.
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      spy.mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if ((init?.method ?? "GET") === "DELETE" && url.pathname.endsWith(`/${victim.bridge_id}`)) {
          return new Response(null, { status: 204 });
        }
        return inner(input, init);
      });
      const before = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
      const [wrapped, version] = [before?.wrapped, before?.shared_key_version];

      await transport.bridges.revoke(victim.bridge_id);

      const after = server.bridges.find((b) => b.bridge_id === victim.bridge_id);
      expect(server.sharedKeyVersion()).toBe(2);
      expect(after?.wrapped).toBe(wrapped);
      expect(after?.shared_key_version).toBe(version);
      expect(server.bridges.find((b) => b.bridge_id === kept.bridge_id)?.shared_key_version).toBe(
        2,
      );
    });

    it("never wraps the next key for a bridge the server added to the list", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const first = await approve(0x41, "breq_x");
      server.injectBridge(bridgeKey(0x42).b64);
      await expect(transport.bridges.revoke(first.bridge_id)).rejects.toThrow(/did not approve/);
      expect(server.bridges.find((b) => b.bridge_id === "pair_injected")?.wrapped).toBe("");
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
    });

    describe("a rolled-back shared key", () => {
      /** Approve two bridges, revoke one, then restore the `bridges` document from
       *  before the revoke and report shared key version 1 again. */
      async function rollBackBridges(): Promise<void> {
        await transport.notes.createNote({ body: "old", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x51, "breq_a");
        const revoked = await approve(0x52, "breq_b");
        const captured = server.docs.get("bridges");
        if (!captured) throw new Error("no bridges document");
        await transport.bridges.revoke(revoked.bridge_id);
        server.docs.set("bridges", { ...captured });
        server.setSharedKeyVersion(1);
        const b = server.bridges.find((x) => x.bridge_id === revoked.bridge_id);
        if (b) b.revoked_at = null;
      }

      it("never saves a note's text under a shared key older than this session used", async () => {
        const note = await transport.notes.createNote({ body: "shared body", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x61, "breq_s1");
        const revoked = await approve(0x62, "breq_s2");
        const noteRow = server.notes.get(note.note_id);
        if (!noteRow) throw new Error("note missing");
        const before = { ...noteRow.snapshot };
        await transport.bridges.revoke(revoked.bridge_id);
        expect(noteRow.seal_key).toBe(2);
        // The server serves the head from before the rotation, under key 1.
        noteRow.snapshot = before;
        noteRow.seal_key = 1;

        const opened = await transport.notes.readBody(note.note_id, { fresh: true });
        await transport.notes
          .patchBody(note.note_id, {
            body: "typed after the revoke",
            opCount: opened.opCount,
            previousSnapshotId: opened.snapshotId,
          })
          .catch(() => {});

        const saves = server.calls
          .filter((c) => c.method === "PATCH" && c.path === `/notes/${note.note_id}`)
          .map((c) => (c.body?.snapshot as { seal_key: number }).seal_key);
        expect(saves).not.toContain(1);
      });

      it("refuses a server that rolls the shared key back", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const first = await approve(0x51, "breq_r");
        await transport.bridges.revoke(first.bridge_id);
        expect(server.sharedKeyVersion()).toBe(2);
        server.setSharedKeyVersion(1);
        await expect(transport.folders.settings.set("work/b", "shared")).rejects.toThrow(
          /older shared key/,
        );
      });

      it("refuses a rolled-back bridges document", async () => {
        await rollBackBridges();
        await transport.notes.createNote({ body: "after", path: "later/b" }).catch(() => undefined);
        await expect(transport.folders.settings.set("later", "shared")).rejects.toThrow(
          /older shared key/,
        );
        expect(sealedUnderOne()).toEqual([]);
      });

      it("refuses it after a reload too, while a note row still names the newer key", async () => {
        await rollBackBridges();
        transport.lock();
        transport = await unlocked();
        await transport.notes.list();
        await transport.notes.createNote({ body: "after", path: "later/b" }).catch(() => undefined);
        await expect(transport.folders.settings.set("later", "shared")).rejects.toThrow(
          /older shared key/,
        );
        expect(sealedUnderOne()).toEqual([]);
      });

      it("refuses it after a reload before anything is listed", async () => {
        await rollBackBridges();
        transport.lock();
        transport = await unlocked();
        const created = await transport.notes
          .createNote({ body: "new secret", path: "work/new" })
          .catch(() => null);
        expect(created && server.notes.get(created.note_id)?.seal_key).not.toBe(1);
        expect(sealedUnderOne()).toEqual([]);
      });

      it("refuses an older key than this session holds, though no note names it", async () => {
        await approve(0x91, "breq_a");
        const revoked = await approve(0x92, "breq_b");
        const captured = server.docs.get("bridges");
        if (!captured) throw new Error("no bridges document");
        await transport.bridges.revoke(revoked.bridge_id);
        server.docs.set("bridges", { ...captured });
        server.setSharedKeyVersion(1);
        await expect(transport.folders.settings.set("later", "shared")).rejects.toThrow(
          /older shared key/,
        );
      });

      it("refuses a key version with no bridges document to match it", async () => {
        // Every write that moves the key writes the document with it, so a newer
        // key than the document names is a replay, from the first read.
        server.setSharedKeyVersion(2);
        await expect(transport.folders.settings.set("a", "shared")).rejects.toThrow(
          /older shared key/,
        );
        server.setSharedKeyVersion(1);
        await transport.folders.settings.set("b", "shared");
      });

      it("refuses an older bridges document while the server's key version is current", async () => {
        await approve(0xa1, "breq_a");
        const revoked = await approve(0xa2, "breq_b");
        const captured = server.docs.get("bridges");
        if (!captured) throw new Error("no bridges document");
        await transport.bridges.revoke(revoked.bridge_id);
        expect(server.sharedKeyVersion()).toBe(2);
        const current = server.docs.get("bridges")?.version ?? 1;
        // At its own number: below this page's mark.
        server.docs.set("bridges", { ...captured });
        await expect(transport.folders.settings.set("later", "shared")).rejects.toThrow(
          /older shared key/,
        );
        // Under the current number: bound to its own, so it does not open.
        server.docs.set("bridges", { ...captured, version: current });
        await expect(transport.folders.settings.set("later", "shared")).rejects.toThrow(
          /would not open/,
        );
      });
    });

    describe("an owed rotation, after one that failed, is finished first", () => {
      /** A shared note and two bridges, and a revoke of the second whose rotation failed. */
      async function owedAfterFailedRotation() {
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x81, "breq_a");
        const victim = await approve(0x82, "breq_b");
        failRotationOnce();
        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
        return note;
      }

      const cases: ReadonlyArray<{
        name: string;
        /** What the person does next, and what it must not have sealed under key 1. */
        act: (note: { note_id: string }) => Promise<void>;
      }> = [
        {
          name: "finishes a rotation it owes before sealing a new note, though the server never asks",
          act: async () => {
            const created = await transport.notes
              .createNote({ body: "new secret", path: "work/new" })
              .catch(() => null);

            expect(created).not.toBeNull();
            expect(server.notes.get(created?.note_id ?? "")?.seal_key).toBe(2);
            expect(sealedUnderOne()).toEqual([]);
          },
        },
        {
          name: "finishes an owed rotation before a save or an accept under a shared key",
          act: async (note) => {
            const key = await contentKey(server);
            const opened = await transport.notes.readBody(note.note_id);
            const before = server.calls.length;

            await transport.notes
              .patchBody(note.note_id, {
                body: "typed",
                opCount: opened.opCount + 1,
                previousSnapshotId: opened.snapshotId,
              })
              .catch(() => undefined);
            expect(server.sharedKeyVersion()).toBe(2);
            server.acceptsFor(note.note_id);
            await transport.proposals
              .accept({ proposal: editProposal(note.note_id, "edit", key), body: "edit" } as never)
              .catch(() => undefined);

            const sealed = sealedSince(before, note.note_id);
            expect(sealed.length).toBeGreaterThan(0);
            expect(sealed).not.toContain(1);
            key.fill(0);
          },
        },
        {
          name: "finishes an owed rotation before an accept under a shared key, with no save first",
          act: async (note) => {
            const key = await contentKey(server);
            await transport.notes.readBody(note.note_id);
            const before = server.calls.length;

            server.acceptsFor(note.note_id);
            await transport.proposals
              .accept({ proposal: editProposal(note.note_id, "edit", key), body: "edit" } as never)
              .catch(() => undefined);

            const sealed = server.calls
              .slice(before)
              .filter((c) => c.method === "POST" && c.path === "/proposals/prop_1/accept")
              .map((c) => (c.body?.materialized_snapshot as { seal_key: number }).seal_key);
            expect(sealed.length).toBeGreaterThan(0);
            expect(sealed).not.toContain(1);
            key.fill(0);
          },
        },
        {
          name: "finishes an owed rotation before sharing a folder with no notes in it",
          act: async () => {
            const key = await contentKey(server);
            const from = server.calls.length;

            await transport.folders.settings.set("empty", "shared");

            expect(sharedRulesUnder(key, 1, from)).toEqual([]);
            key.fill(0);
          },
        },
      ];

      for (const { name, act } of cases) {
        it(name, async () => {
          const note = await owedAfterFailedRotation();

          await act(note);

          expect(server.sharedKeyVersion()).toBe(2);
        });
      }

      it("a new note takes its level from the rules read after an owed rotation", async () => {
        await owedAfterFailedRotation();
        const other = await unlocked();
        // Another device un-shares `work` as this tab starts the owed rotation.
        const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
        const inner = spy.getMockImplementation();
        if (!inner) throw new Error("fake server not installed");
        let raced = false;
        spy.mockImplementation(async (input, init) => {
          const get = (init?.method ?? "GET") === "GET";
          if (!raced && get && new URL(String(input)).pathname.endsWith("/bridges")) {
            raced = true;
            await asAnotherDevice(() => other.folders.settings.set("work", null));
          }
          return inner(input, init);
        });

        const created = await transport.notes.createNote({ body: "secret", path: "work/new" });

        expect(raced).toBe(true);
        expect(server.notes.get(created.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        other.lock();
      });
    });

    describe("148: a write the server refuses while a rotation is owed", () => {
      const cases: ReadonlyArray<{
        name: string;
        /** `revokedElsewhere` lands the Disconnect of `bridgeId` from another tab, or
         *  from before a reload, that this page does not know of: the bridge still
         *  holds key 1. */
        act: (ctx: {
          note: { note_id: string };
          bridgeId: string;
          revokedElsewhere: () => void;
        }) => Promise<void>;
      }> = [
        {
          name: "finishes an owed rotation before sharing anything new",
          act: async ({ revokedElsewhere }) => {
            await transport.notes.createNote({ body: "y", path: "later/b" });
            // The revoke lands, but the rotation after it never ran (a closed tab).
            revokedElsewhere();

            await transport.folders.settings.set("later", "shared");

            expect(server.notes.size).toBeGreaterThan(0);
            for (const n of server.notes.values()) {
              if (n.access !== "private") expect(n.seal_key).toBe(2);
            }
          },
        },
        {
          name: "W5: a revoke this page does not know of: the save is refused, the debt is paid",
          act: async ({ note, bridgeId, revokedElsewhere }) => {
            const read = await transport.notes.readBody(note.note_id, { fresh: true });
            const landed = server.notes.get(note.note_id)?.snapshot.payload;
            revokedElsewhere();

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
            expect(row(bridgeId).shared_key_version).toBe(1);

            const again = await transport.notes.readBody(note.note_id, { fresh: true });
            await transport.notes.patchBody(note.note_id, {
              body: "typed after the revoke",
              opCount: again.opCount + 1,
              previousSnapshotId: again.snapshotId,
            });
            expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
          },
        },
        {
          name: "W5: the same, on an accept: it pays the debt and lands under the next key",
          act: async ({ note, bridgeId, revokedElsewhere }) => {
            await transport.notes.list();
            revokedElsewhere();
            server.acceptsFor(note.note_id);
            const key = await contentKey(server);

            await transport.proposals.accept({
              proposal: editProposal(note.note_id, "B", key),
              body: "B",
            } as never);

            expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(2);
            expect(row(bridgeId).shared_key_version).toBe(1);
          },
        },
        {
          name: "T7: a rename of a shared note waits, and lands under the next key",
          act: async ({ note, revokedElsewhere }) => {
            revokedElsewhere();
            const meta = server.notes.get(note.note_id)?.meta;

            await transport.notes.updateMetadata(note.note_id, { path: "work/renamed" });

            expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
            expect(server.notes.get(note.note_id)?.meta).not.toBe(meta);
            const listed = (await transport.notes.list()).find((n) => n.note_id === note.note_id);
            expect(listed?.path).toBe("work/renamed");
            const sent = server.calls.filter(
              (c) =>
                c.method === "POST" && c.path === "/notes/batch" && c.body?.rotation === undefined,
            );
            const landed = sent.at(-1)?.body as { notes: Array<{ seal_key?: number }> };
            expect(landed.notes.every((n) => n.seal_key === undefined || n.seal_key === 2)).toBe(
              true,
            );
          },
        },
        {
          name: "R4: a rules write waits, and its shared rules land under the next key",
          act: async ({ revokedElsewhere }) => {
            revokedElsewhere();

            await transport.folders.settings.set("more", "shared");

            const doc = server.docs.get("shared_rules");
            if (!doc) throw new Error("no shared rules");
            const key = await contentKey(server);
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
          },
        },
        {
          name: "the news of a debt costs no try: a rotation and a stale read after it still land",
          act: async ({ note, revokedElsewhere }) => {
            revokedElsewhere();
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
          },
        },
      ];

      for (const { name, act } of cases) {
        it(name, async () => {
          const note = await shared();
          const x = await approve(0x41, "breq_x");

          await act({
            note,
            bridgeId: x.bridge_id,
            revokedElsewhere: () => {
              row(x.bridge_id).revoked_at = "2026-11-04T00:00:00Z";
            },
          });

          expect(server.sharedKeyVersion()).toBe(2);
        });
      }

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
            sharedKeyFor(await contentKey(server), 2),
            adForVaultDoc("shared_rules", doc.version),
          ),
        );
        expect(rules).toEqual([expect.objectContaining({ folder_path: "work", access: "shared" })]);
      });
    });

    describe("while an owed rotation keeps failing", () => {
      /** Approve two bridges and revoke the second, with the head of `stuck` (a shared
       *  note) one this tab cannot open, so no rotation can finish. */
      async function rotationStuckOn(stuck: string) {
        await approve(0xa1, "breq_a");
        const victim = await approve(0xa2, "breq_b");
        const noteRow = server.notes.get(stuck);
        if (!noteRow) throw new Error("note missing");
        noteRow.snapshot = { ...noteRow.snapshot, payload: NOT_AN_ENVELOPE };
        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
      }

      it("lets private work through while an owed rotation keeps failing, and recovers on Remove", async () => {
        const stuck = await transport.notes.createNote({ body: "x", path: "work/a" });
        const mine = await transport.notes.createNote({ body: "private", path: "home/p" });
        await transport.folders.settings.set("work", "shared");
        await rotationStuckOn(stuck.note_id);

        const opened = await transport.notes.readBody(mine.note_id);
        await transport.notes.patchBody(mine.note_id, {
          body: "still mine",
          opCount: opened.opCount + 1,
          previousSnapshotId: opened.snapshotId,
        });
        const created = await transport.notes.createNote({ body: "new", path: "home/q" });
        expect(server.notes.get(created.note_id)?.seal_key).toBe(0);
        // Nothing new under the key the revoked bridge holds.
        await expect(
          transport.notes.createNote({ body: "shared", path: "work/new" }),
        ).rejects.toThrow(/could not be opened/);

        await transport.notes.delete(stuck.note_id);
        expect(server.notes.get(stuck.note_id)?.deleted_at).not.toBeNull();
        const made = await transport.notes.createNote({ body: "shared", path: "work/new" });
        expect(server.sharedKeyVersion()).toBe(2);
        expect(server.notes.get(made.note_id)?.seal_key).toBe(2);
      });

      it("while an owed rotation keeps failing, un-sharing goes through and a shared rename does not", async () => {
        const stuck = await transport.notes.createNote({ body: "x", path: "work/a" });
        const renamed = await transport.notes.createNote({ body: "y", path: "work/b" });
        const more = await transport.notes.createNote({ body: "z", path: "more/c" });
        await transport.folders.settings.set("work", "shared");
        await transport.folders.settings.set("more", "shared");
        await rotationStuckOn(stuck.note_id);
        const metaBefore = server.notes.get(renamed.note_id)?.meta;

        await expect(
          transport.notes.updateMetadata(renamed.note_id, { path: "work/b2" }),
        ).rejects.toThrow(/could not be opened/);
        expect(server.notes.get(renamed.note_id)?.meta).toBe(metaBefore);

        await transport.folders.settings.set("more", null);
        expect(server.notes.get(more.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      });

      it("while an owed rotation keeps failing, a private exception and trusted to shared go through", async () => {
        const stuck = await transport.notes.createNote({ body: "x", path: "work/a" });
        const team = await transport.notes.createNote({ body: "y", path: "team/b" });
        await transport.folders.settings.set("work", "shared");
        await transport.folders.settings.set("team", "trusted");
        await rotationStuckOn(stuck.note_id);

        await transport.folders.settings.set("work/secret", "private");
        await transport.folders.settings.set("team", "shared");

        expect(server.notes.get(team.note_id)?.access).toBe("shared");
        expect(server.sharedKeyVersion()).toBe(1);
      });

      it("while an owed rotation keeps failing, an un-share writes no rules under the old key", async () => {
        const key = await contentKey(server);
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.notes.createNote({ body: "z", path: "more/c" });
        await transport.folders.settings.set("work", "shared");
        await transport.folders.settings.set("more", "shared");
        await approve(0xe1, "breq_a");
        const victim = await approve(0xe2, "breq_b");
        intercept((method, path, body) =>
          isBatch(method, path) && (body as { rotation?: unknown }).rotation !== undefined
            ? json(500, { code: "internal", message: "down" })
            : null,
        );
        await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
        const from = server.calls.length;

        await transport.folders.settings.set("more", null);

        expect(server.sharedKeyVersion()).toBe(1);
        expect(sharedRulesUnder(key, 1, from)).toEqual([]);
        key.fill(0);
      });
    });

    describe("the key a write seals under", () => {
      it("saves and accepts on a shared note read before this tab's own revoke", async () => {
        const key = await contentKey(server);
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        await approve(0x63, "breq_a");
        const victim = await approve(0x64, "breq_b");
        const opened = await transport.notes.readBody(note.note_id);
        await transport.bridges.revoke(victim.bridge_id);
        expect(server.notes.get(note.note_id)?.seal_key).toBe(2);

        // The rotation moved the head, with the same text: this tab's own re-seal is
        // no conflict, and the save lands on it, under the new key.
        const save = await transport.notes
          .patchBody(note.note_id, {
            body: "typed",
            opCount: opened.opCount + 1,
            previousSnapshotId: opened.snapshotId,
          })
          .then(
            () => null,
            (e: unknown) => e,
          );
        expect(save).toBeNull();
        server.acceptsFor(note.note_id);
        await transport.proposals.accept({
          proposal: editProposal(note.note_id, "edit", key),
          body: "edit",
        } as never);

        expect(sealedSince(0, note.note_id)).toEqual([2, 2]);
        key.fill(0);
      });

      it("an other tab's rotation turns a save and an accept of an open note into a conflict", async () => {
        const key = await contentKey(server);
        const note = await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const other = await unlocked();
        await other.notes.list();
        const opened = await other.notes.readBody(note.note_id);
        await approve(0xd4, "breq_a");
        const victim = await approve(0xd5, "breq_b");
        await transport.bridges.revoke(victim.bridge_id);
        await other.notes.list();
        await other.folders.settings.list();

        const save = await other.notes
          .patchBody(note.note_id, {
            body: "typed",
            opCount: opened.opCount + 1,
            previousSnapshotId: opened.snapshotId,
          })
          .then(
            () => null,
            (e: unknown) => e,
          );
        expect(save).toMatchObject({ status: 409 });
        server.acceptsFor(note.note_id);
        await other.proposals.accept({
          proposal: editProposal(note.note_id, "edit", key),
          body: "edit",
        } as never);

        const sealed = server.calls
          .filter((c) => c.method === "PATCH" || c.path === "/proposals/prop_1/accept")
          .map(
            (c) =>
              ((c.body?.snapshot ?? c.body?.materialized_snapshot) as { seal_key: number })
                .seal_key,
          );
        expect(sealed).toEqual([2]);
        other.lock();
        key.fill(0);
      });

      it("an accept does not reuse a note's cached metadata when the server lists it under another key", async () => {
        const key = await contentKey(server);
        const target = await transport.notes.createNote({
          body: "private before",
          path: "journal/day",
        });
        await transport.notes.list();
        const noteRow = server.notes.get(target.note_id);
        if (!noteRow) throw new Error("note missing");
        // Only the row names key 1; its metadata and head are still under the
        // content key. The repair batch the re-list sends is refused.
        noteRow.seal_key = 1;
        intercept((method, path) =>
          isBatch(method, path) ? json(500, { code: "internal", message: "down" }) : null,
        );
        await transport.notes.list();
        await new Promise((r) => setTimeout(r, 20));
        server.acceptsFor(target.note_id);

        await transport.proposals
          .accept({
            proposal: editProposal(target.note_id, "accepted text", key),
            body: "accepted text",
          } as never)
          .catch(() => undefined);

        expect(acceptKeys()).not.toContain(1);
        key.fill(0);
      });

      it("an accept after a head read that did not open does not use the key that read named", async () => {
        const key = await contentKey(server);
        const target = await transport.notes.createNote({
          body: "private before",
          path: "journal/day",
        });
        await transport.notes.list();
        let served = false;
        intercept((method, path) => {
          if (served || method !== "GET" || !path.endsWith(`/notes/${target.note_id}`)) {
            return null;
          }
          served = true;
          return json(200, {
            note_id: target.note_id,
            snapshot_id: "junk-snap",
            ciphertext: NOT_AN_ENVELOPE,
            seal_key: 1,
            nonce: "",
            associated_data: "",
            op_count: 0,
            created_at: "2026-10-10T00:00:00Z",
          });
        });
        // The review panel shows nothing for a body that will not open.
        await expect(transport.notes.readBody(target.note_id)).rejects.toThrow();
        server.acceptsFor(target.note_id);

        await transport.proposals
          .accept({
            proposal: editProposal(target.note_id, "reviewer text", key),
            body: "reviewer text",
          } as never)
          .catch(() => undefined);

        expect(acceptKeys()).not.toContain(1);
        key.fill(0);
      });
    });
  });

  describe("forget", () => {
    describe("a failed disconnect says what happened in words a person can act on", () => {
      it("a disconnect with no answer, and no list after it, says the bridge may still be connected", async () => {
        const victim = await approve(0xd1, "breq_hung");
        intercept((method, path) => {
          if (method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)) {
            throw new TypeError("Failed to fetch");
          }
          if (method === "GET" && path.endsWith("/bridges")) throw new TypeError("Failed to fetch");
          return null;
        });

        const refused = await transport.bridges.revoke(victim.bridge_id).catch((e: Error) => e);

        expect(String(refused)).toMatch(/may still be connected/);
        expect(String(refused)).not.toMatch(/Failed to fetch/);
      });

      it("a disconnect the server answers with its own words, while it still lists the bridge, says the same", async () => {
        const victim = await approve(0xd2, "breq_404");
        intercept((method, path) =>
          method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)
            ? json(404, { code: "not_found", message: "bridge not found" })
            : null,
        );

        const refused = await transport.bridges.revoke(victim.bridge_id).catch((e: Error) => e);

        expect(String(refused)).toMatch(/may still be connected/);
        expect(String(refused)).not.toMatch(/bridge not found/);
      });
    });

    describe("deny", () => {
      it("61: a deny stays in this browser, so no account can turn another's bridge away", async () => {
        const k = ask(0xd4, "breq_mine", "laptop");
        const before = server.calls.length;

        await transport.bridges.deny("breq_mine");

        expect(server.calls.slice(before)).toEqual([]);
        expect(await transport.bridges.find(k.fingerprint)).not.toBeNull();
      });

      it("158: an approve answered 503, then denied, gets no wrap from the next rotation", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const victim = await approve(0x64, "breq_a");
        let pinned = "";
        intercept((method, path, body) => {
          if (method !== "POST" || !path.endsWith("/breq_d/approve")) return null;
          pinned = (body as { bridge_id: string }).bridge_id;
          return json(503, { code: "unavailable", message: "down" });
        });
        const { request, k } = await waiting(0x65, "breq_d");
        await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();
        expect(pinned).not.toBe("");

        await transport.bridges.deny("breq_d");
        // A server that lists the denied request's bridge as connected after all.
        server.bridges.push({
          bridge_id: pinned,
          label: "breq_d",
          public_key: k.b64,
          fingerprint: k.fingerprint,
          shared_key_version: 1,
          wrapped: "",
          revoked_at: null,
        });
        server.requireExactBridges(false);
        await transport.bridges.revoke(victim.bridge_id).catch(() => undefined);

        expect(server.bridges.find((b) => b.bridge_id === pinned)?.wrapped).toBe("");
      });

      it("158: a document that will not open does not stop the deny after an approve answered 503", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        intercept((method, path) => {
          if (method !== "POST" || !path.endsWith("/breq_e/approve")) return null;
          return json(503, { code: "unavailable", message: "down" });
        });
        const { request } = await waiting(0x68, "breq_e");
        await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();
        const stored = server.docs.get("access_rules");
        if (!stored) throw new Error("no access_rules document");
        server.docs.set("access_rules", { ...stored, payload: NOT_AN_ENVELOPE });

        await expect(transport.bridges.deny("breq_e")).resolves.toBe("denied");
      });

      it("218: a deny after an approve answered 503 that landed disconnects it, and the key moves", async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const { request } = await waiting(0x69, "breq_f");
        const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
        const inner = spy.getMockImplementation();
        if (!inner) throw new Error("fake server not installed");
        let pinned = "";
        spy.mockImplementation(async (input, init) => {
          const res = await inner(input, init);
          const path = new URL(String(input)).pathname;
          if (init?.method !== "POST" || !path.endsWith("/breq_f/approve")) return res;
          pinned = JSON.parse(String(init.body)).bridge_id;
          // It landed; the gateway in front of the server answered for it.
          return json(503, { code: "unavailable", message: "down" });
        });
        await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();
        expect(server.bridges.find((b) => b.bridge_id === pinned)?.revoked_at).toBeNull();

        await expect(transport.bridges.deny("breq_f")).resolves.toBe("disconnected");

        expect(server.bridges.find((b) => b.bridge_id === pinned)?.revoked_at).not.toBeNull();
        expect(server.sharedKeyVersion()).toBe(2);
      });

      it("218: a deny after an unanswered approve that never landed sends no DELETE", async () => {
        const { request } = await waiting(0x6a, "breq_g");
        intercept((method, path) =>
          method === "POST" && path.endsWith("/breq_g/approve")
            ? json(503, { code: "unavailable", message: "down" })
            : null,
        );
        await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();

        await expect(transport.bridges.deny("breq_g")).resolves.toBe("denied");

        expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
      });
    });

    it("130: a revoke that lands but is answered a gateway's 504 still rotates the key", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await approve(0x66, "breq_a");
      const victim = await approve(0x67, "breq_b");
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      spy.mockImplementation(async (input, init) => {
        const res = await inner(input, init);
        const path = new URL(String(input)).pathname;
        if (init?.method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)) {
          return new Response("<html>Gateway Timeout</html>", { status: 504 });
        }
        return res;
      });
      const wrapped = server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped;

      await transport.bridges.revoke(victim.bridge_id);

      expect(server.sharedKeyVersion()).toBe(2);
      expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped).toBe(wrapped);
    });

    it("a revoke the server applies but answers with an error still rotates", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await approve(0xc7, "breq_a");
      const victim = await approve(0xc8, "breq_b");
      const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
      const inner = spy.getMockImplementation();
      if (!inner) throw new Error("fake server not installed");
      spy.mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if ((init?.method ?? "GET") === "DELETE" && url.pathname.endsWith(`/${victim.bridge_id}`)) {
          await inner(input, init);
          return json(500, { code: "internal", message: "down" });
        }
        return inner(input, init);
      });

      await transport.bridges.revoke(victim.bridge_id);

      expect(server.sharedKeyVersion()).toBe(2);
      const created = await transport.notes.createNote({ body: "new secret", path: "work/new" });

      expect(server.notes.get(created.note_id)?.seal_key).toBe(2);
      expect(sealedUnderOne()).toEqual([]);
    });

    it("a revoke that lands but answers an error, with the list after it failing, still owes a rotation", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      const victim = await approve(0xe5, "breq_a");
      await approve(0xe6, "breq_b");
      let failList = false;
      intercept((method, path) => {
        if (method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)) {
          const b = server.bridges.find((x) => x.bridge_id === victim.bridge_id);
          if (b) b.revoked_at = "2026-11-02T00:00:00Z";
          failList = true;
          return json(500, { code: "internal", message: "down" });
        }
        if (failList && method === "GET" && path.endsWith("/bridges")) {
          failList = false;
          return json(503, { code: "unavailable", message: "down" });
        }
        return null;
      });
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow();

      const created = await transport.notes.createNote({ body: "new", path: "work/new" });

      expect(server.notes.get(created.note_id)?.seal_key).toBe(2);
    });

    it("a revoke whose unpin fails leaves the bridge connected, not revoked with its key pinned", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await approve(0x95, "breq_a");
      const victim = await approve(0x96, "breq_b");
      let failUnpin = true;
      intercept((method, path) => {
        if (failUnpin && isBatch(method, path)) {
          failUnpin = false;
          return json(500, { code: "internal", message: "down" });
        }
        return null;
      });

      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow();

      expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
      expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.revoked_at).toBeNull();
    });

    it("seals nothing under the revoked key when the list after a revoke fails", async () => {
      await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await approve(0x97, "breq_a");
      const victim = await approve(0x98, "breq_b");
      let deleted = false;
      let failList = true;
      intercept((method, path) => {
        if (method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)) deleted = true;
        if (deleted && failList && method === "GET" && path.endsWith("/bridges")) {
          failList = false;
          return json(500, { code: "internal", message: "down" });
        }
        return null;
      });
      await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow();

      const created = await transport.notes
        .createNote({ body: "new secret", path: "work/new" })
        .catch(() => null);

      expect(created && server.notes.get(created.note_id)?.seal_key).not.toBe(1);
      expect(sealedUnderOne()).toEqual([]);
    });

    for (const { step, fails } of [
      {
        step: "DELETE",
        fails: (method: string, path: string, gone: string) =>
          method === "DELETE" && path.endsWith(`/${gone}`),
      },
      { step: "unpin", fails: (method: string, path: string) => isBatch(method, path) },
    ]) {
      it(`a revoke whose ${step} fails stays out of every rotation, and nothing rotates until it lands`, async () => {
        await transport.notes.createNote({ body: "x", path: "work/a" });
        await transport.folders.settings.set("work", "shared");
        const stays = await approve(0xc1, "breq_a");
        const gone = await approve(0xc2, "breq_b");
        const other = await approve(0xc3, "breq_c");
        let failing = true;
        intercept((method, path) => {
          if (failing && fails(method, path, gone.bridge_id)) {
            failing = false;
            return json(500, { code: "internal", message: "down" });
          }
          return null;
        });
        await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );

        await expect(transport.bridges.revoke(other.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );
        expect(server.sharedKeyVersion()).toBe(1);

        await transport.bridges.revoke(gone.bridge_id);

        expect(server.sharedKeyVersion()).toBe(2);
        expect(server.bridges.find((b) => b.bridge_id === gone.bridge_id)?.shared_key_version).toBe(
          1,
        );
        expect(
          server.bridges.find((b) => b.bridge_id === stays.bridge_id)?.shared_key_version,
        ).toBe(2);
      });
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
        await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );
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

        await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );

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
        await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );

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
          if (
            armed &&
            (init?.method ?? "GET") === "POST" &&
            String(input).endsWith("/notes/batch")
          ) {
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
          if (
            armed &&
            (init?.method ?? "GET") === "POST" &&
            String(input).endsWith("/notes/batch")
          ) {
            armed = false;
            noAnswer();
          }
          return res;
        });
        await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );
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

        await expect(transport.bridges.revoke(kept.bridge_id)).rejects.toThrow(
          /Disconnect it again/,
        );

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
          if (
            armed &&
            (init?.method ?? "GET") === "POST" &&
            String(input).endsWith("/notes/batch")
          ) {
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
        server.docs.set("bridges", { ...stored, payload: NOT_AN_ENVELOPE });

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

          await expect(transport.bridges.revoke(x.bridge_id)).rejects.toThrow(
            /Disconnect it again/,
          );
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
        server.docs.set(
          "bridges",
          await reboundDoc(server, SECRET, "bridges", before, real.version),
        );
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
        server.docs.set(
          "bridges",
          await reboundDoc(server, SECRET, "bridges", before, real.version),
        );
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
  });
});
