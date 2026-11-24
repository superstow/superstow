/**
 * The web transport's side of bridges: what a share does to a note's key,
 * approving a bridge by its code, and rotating the shared key on revoke.
 */

import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams, Proposal } from "@/lib/api/types";
import { normaliseCode } from "@/lib/bridge-approval";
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
import { createTestSessionStore } from "@/lib/session/store";
import { createHttpTransport } from "@/lib/transport/http";
import type { Transport } from "@/lib/transport/types";
import { asAnotherDevice } from "../../../support/web-locks";
import { APPROVAL_SECRET, type FakeServer, installFakeServer, reboundDoc } from "./fake-server";

const KDF: KdfParams = {
  algorithm: "argon2id",
  v: 19,
  t: 2,
  m: 19456,
  p: 1,
  salt: "AAECAwQFBgcICQoLDA0ODw==",
};

async function unlocked(): Promise<Transport> {
  const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
  const t = createHttpTransport({ api, draftBackend: {} as never });
  await t.unlock({
    passphrase: "correct horse battery staple",
    accountId: "ACRN-TEST-0001",
    kdfParams: KDF,
  });
  return t;
}

/** A bridge's public key (any 32 bytes that are not a low-order point). */
function bridgeKey(fill: number): { b64: string; fingerprint: string } {
  const pk = new Uint8Array(32).fill(fill);
  const b64 = btoa(String.fromCharCode(...pk))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { b64, fingerprint: fingerprintOf(pk) };
}

const SECRET = { passphrase: "correct horse battery staple", accountId: "ACRN-TEST-0001" };

describe("bridges in the web transport", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    server.requireExactBridges();
    transport = await unlocked();
  });

  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  it("moves a note to the shared key when it is shared, and back when it is not", async () => {
    const note = await transport.notes.createNote({
      body: "agents may read this",
      path: "work/plan",
    });
    expect(server.notes.get(note.note_id)?.seal_key).toBe(0);
    const before = server.notes.get(note.note_id)?.snapshot.payload;

    await transport.folders.settings.set("work", "shared");
    const shared = server.notes.get(note.note_id);
    expect(shared?.access).toBe("shared");
    expect(shared?.seal_key).toBe(1);
    expect(shared?.snapshot.seal_key).toBe(1);
    expect(shared?.snapshot.payload).not.toBe(before);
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

  it("finds a bridge by its code, and refuses one whose key does not match it", async () => {
    const real = bridgeKey(0x11);
    const other = bridgeKey(0x22);
    server.addBridgeRequest({
      request_id: "breq_a",
      public_key: real.b64,
      fingerprint: real.fingerprint,
      label: "laptop",
    });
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

  it("rotates the shared key on revoke: every shared note re-sealed, the rest re-wrapped", async () => {
    const note = await transport.notes.createNote({ body: "shared body", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    for (const [id, fill] of [
      ["breq_1", 0x31],
      ["breq_2", 0x32],
    ] as const) {
      const k = bridgeKey(fill);
      server.addBridgeRequest({
        request_id: id,
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: id,
      });
      const r = await transport.bridges.find(k.fingerprint);
      await transport.bridges.approve(r as NonNullable<typeof r>, APPROVAL_SECRET);
    }
    const [first, second] = server.bridges;
    const secondWrapBefore = second?.wrapped;

    await transport.bridges.revoke(first?.bridge_id ?? "");

    expect(server.sharedKeyVersion()).toBe(2);
    expect(server.notes.get(note.note_id)?.seal_key).toBe(2);
    expect(second?.shared_key_version).toBe(2);
    expect(second?.wrapped).not.toBe(secondWrapBefore);
    expect((await transport.notes.readBody(note.note_id)).body).toBe("shared body");
  });

  async function approve(fill: number, id: string) {
    const k = bridgeKey(fill);
    server.addBridgeRequest({
      request_id: id,
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label: id,
    });
    const r = await transport.bridges.find(k.fingerprint);
    return transport.bridges.approve(r as NonNullable<typeof r>, APPROVAL_SECRET);
  }

  it("stores a bridge under the name given at approval, and renames it", async () => {
    const k = bridgeKey(0x31);
    server.addBridgeRequest({
      request_id: "breq_named",
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label: "bridge on laptop",
    });
    const r = await transport.bridges.find(k.fingerprint);
    const bridge = await transport.bridges.approve(
      r as NonNullable<typeof r>,
      APPROVAL_SECRET,
      "work laptop",
    );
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

  it("never saves a note's text under a shared key older than this session used", async () => {
    const note = await transport.notes.createNote({ body: "shared body", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0x61, "breq_s1");
    const revoked = await approve(0x62, "breq_s2");
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("note missing");
    const before = { ...row.snapshot };
    await transport.bridges.revoke(revoked.bridge_id);
    expect(row.seal_key).toBe(2);
    // The server serves the head from before the rotation, under key 1.
    row.snapshot = before;
    row.seal_key = 1;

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

  it("never wraps the next key for a bridge the server added to the list", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const first = await approve(0x41, "breq_x");
    server.injectBridge(bridgeKey(0x42).b64);
    await expect(transport.bridges.revoke(first.bridge_id)).rejects.toThrow(/did not approve/);
    expect(server.bridges.find((b) => b.bridge_id === "pair_injected")?.wrapped).toBe("");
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

  describe("a failed disconnect or approve says what happened in words a person can act on", () => {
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

    it("an approve for a request no longer waiting says to start the bridge again", async () => {
      const k = bridgeKey(0xd3);
      server.addBridgeRequest({
        request_id: "breq_stale",
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: "laptop",
      });
      const request = await transport.bridges.find(k.fingerprint);
      if (!request) throw new Error("no request");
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

    it("61: a deny stays in this browser, so no account can turn another's bridge away", async () => {
      const k = bridgeKey(0xd4);
      server.addBridgeRequest({
        request_id: "breq_mine",
        public_key: k.b64,
        fingerprint: k.fingerprint,
        label: "laptop",
      });
      const before = server.calls.length;

      await transport.bridges.deny("breq_mine");

      expect(server.calls.slice(before)).toEqual([]);
      expect(await transport.bridges.find(k.fingerprint)).not.toBeNull();
    });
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
    expect(server.bridges.find((b) => b.bridge_id === kept.bridge_id)?.shared_key_version).toBe(2);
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
  const sealedUnderOne = () => [...server.notes.values()].filter((n) => n.seal_key === 1);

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
    await expect(transport.folders.settings.set("a", "shared")).rejects.toThrow(/older shared key/);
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

  /** Route requests through `answer` first; `null` falls through to the fake
   *  server. */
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
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const rotationOwed = () =>
    json(409, { code: "conflict", message: "rotate first", details: { rotation_owed: true } });

  it("a failed rotation then a replayed bridges document does not re-pin the revoked key", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0x61, "breq_a");
    const victim = await approve(0x62, "breq_b");
    const beforeUnpin = server.docs.get("bridges");
    if (!beforeUnpin) throw new Error("no bridges document");
    let failRotation = true;
    let oweRotation = false;
    intercept((method, path, body) => {
      if (method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)) {
        return new Response(null, { status: 204 });
      }
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      const rotating = (body as { rotation?: unknown }).rotation !== undefined;
      if (rotating && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      if (!rotating && oweRotation) {
        oweRotation = false;
        return rotationOwed();
      }
      return null;
    });
    const wrapped = server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped;

    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
    // The pins from before the unpin, at the same key version, served again.
    const current = server.docs.get("bridges");
    server.docs.set(
      "bridges",
      await reboundDoc(server, SECRET, "bridges", beforeUnpin, current?.version ?? 1),
    );
    oweRotation = true;
    await transport.folders.settings.set("later", "shared").catch(() => undefined);

    expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped).toBe(wrapped);
  });

  it("158: an approve answered 503, then denied, gets no wrap from the next rotation", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const victim = await approve(0x64, "breq_a");
    const k = bridgeKey(0x65);
    server.addBridgeRequest({
      request_id: "breq_d",
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label: "breq_d",
    });
    let pinned = "";
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/breq_d/approve")) return null;
      pinned = (body as { bridge_id: string }).bridge_id;
      return json(503, { code: "unavailable", message: "down" });
    });
    const request = await transport.bridges.find(k.fingerprint);
    await expect(
      transport.bridges.approve(request as NonNullable<typeof request>, APPROVAL_SECRET),
    ).rejects.toThrow();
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
    const k = bridgeKey(0x68);
    server.addBridgeRequest({
      request_id: "breq_e",
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label: "breq_e",
    });
    intercept((method, path) => {
      if (method !== "POST" || !path.endsWith("/breq_e/approve")) return null;
      return json(503, { code: "unavailable", message: "down" });
    });
    const request = await transport.bridges.find(k.fingerprint);
    await expect(
      transport.bridges.approve(request as NonNullable<typeof request>, APPROVAL_SECRET),
    ).rejects.toThrow();
    const stored = server.docs.get("access_rules");
    if (!stored) throw new Error("no access_rules document");
    server.docs.set("access_rules", { ...stored, payload: "bm90IGFuIGVudmVsb3Bl" });

    await expect(transport.bridges.deny("breq_e")).resolves.toBe("denied");
  });

  /** A request for `fill`'s key, found by its code. */
  async function waiting(fill: number, id: string) {
    const k = bridgeKey(fill);
    server.addBridgeRequest({
      request_id: id,
      public_key: k.b64,
      fingerprint: k.fingerprint,
      label: id,
    });
    const request = await transport.bridges.find(k.fingerprint);
    if (!request) throw new Error("no request");
    return request;
  }

  it("218: a deny after an approve answered 503 that landed disconnects it, and the key moves", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const request = await waiting(0x69, "breq_f");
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
    const request = await waiting(0x6a, "breq_g");
    intercept((method, path) =>
      method === "POST" && path.endsWith("/breq_g/approve")
        ? json(503, { code: "unavailable", message: "down" })
        : null,
    );
    await expect(transport.bridges.approve(request, APPROVAL_SECRET)).rejects.toThrow();

    await expect(transport.bridges.deny("breq_g")).resolves.toBe("denied");

    expect(server.calls.some((c) => c.method === "DELETE")).toBe(false);
  });

  describe("246: an approve answered 404 after an earlier try from this page got no answer", () => {
    /** The first try is answered 503 without landing; the retry lands it late, then
     *  is answered 404 because the request is no longer waiting. */
    async function earlierTryLandsLate(fill: number, id: string) {
      const request = await waiting(fill, id);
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
      if (owe && method === "POST" && path.endsWith("/notes/batch")) {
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

  it("finishes a rotation it owes before sealing a new note, though the server never asks", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0x81, "breq_a");
    const victim = await approve(0x82, "breq_b");
    let failRotation = true;
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      if ((body as { rotation?: unknown }).rotation !== undefined && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);

    const created = await transport.notes
      .createNote({ body: "new secret", path: "work/new" })
      .catch(() => null);

    expect(created).not.toBeNull();
    expect(server.notes.get(created?.note_id ?? "")?.seal_key).toBe(2);
    expect(sealedUnderOne()).toEqual([]);
  });

  it("a revoke whose unpin fails leaves the bridge connected, not revoked with its key pinned", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0x95, "breq_a");
    const victim = await approve(0x96, "breq_b");
    let failUnpin = true;
    intercept((method, path) => {
      if (failUnpin && method === "POST" && path.endsWith("/notes/batch")) {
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

  it("lets private work through while an owed rotation keeps failing, and recovers on Remove", async () => {
    const stuck = await transport.notes.createNote({ body: "x", path: "work/a" });
    const mine = await transport.notes.createNote({ body: "private", path: "home/p" });
    await transport.folders.settings.set("work", "shared");
    await approve(0xa1, "breq_a");
    const victim = await approve(0xa2, "breq_b");
    // A shared head this tab cannot open, so no rotation can finish.
    const row = server.notes.get(stuck.note_id);
    if (!row) throw new Error("note missing");
    row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);

    const opened = await transport.notes.readBody(mine.note_id);
    await transport.notes.patchBody(mine.note_id, {
      body: "still mine",
      opCount: opened.opCount + 1,
      previousSnapshotId: opened.snapshotId,
    });
    const created = await transport.notes.createNote({ body: "new", path: "home/q" });
    expect(server.notes.get(created.note_id)?.seal_key).toBe(0);
    // Nothing new under the key the revoked bridge holds.
    await expect(transport.notes.createNote({ body: "shared", path: "work/new" })).rejects.toThrow(
      /could not be opened/,
    );

    await transport.notes.delete(stuck.note_id);
    expect(server.notes.get(stuck.note_id)?.deleted_at).not.toBeNull();
    const shared = await transport.notes.createNote({ body: "shared", path: "work/new" });
    expect(server.sharedKeyVersion()).toBe(2);
    expect(server.notes.get(shared.note_id)?.seal_key).toBe(2);
  });

  async function contentKey(): Promise<Uint8Array> {
    const door = server.wraps[0];
    if (!door) throw new Error("the account has no door");
    const kek = await deriveKek("correct horse battery staple", door.kdf_params);
    return unwrapContentKey(door.wrapped_key, kek, "ACRN-TEST-0001");
  }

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

  it("saves and accepts on a shared note read before this tab's own revoke", async () => {
    const key = await contentKey();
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

    const sealed = server.calls
      .filter((c) => c.path === `/notes/${note.note_id}` || c.path === "/proposals/prop_1/accept")
      .filter((c) => c.method !== "GET")
      .map(
        (c) =>
          ((c.body?.snapshot ?? c.body?.materialized_snapshot) as { seal_key: number }).seal_key,
      );
    expect(sealed).toEqual([2, 2]);
    key.fill(0);
  });

  it("finishes an owed rotation before a save or an accept under a shared key", async () => {
    const key = await contentKey();
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0x65, "breq_a");
    const victim = await approve(0x66, "breq_b");
    let failRotation = true;
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      if ((body as { rotation?: unknown }).rotation !== undefined && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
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

    const sealed = server.calls
      .slice(before)
      .filter((c) => c.path === `/notes/${note.note_id}` || c.path === "/proposals/prop_1/accept")
      .filter((c) => c.method !== "GET")
      .map(
        (c) =>
          ((c.body?.snapshot ?? c.body?.materialized_snapshot) as { seal_key: number }).seal_key,
      );
    expect(sealed.length).toBeGreaterThan(0);
    expect(sealed).not.toContain(1);
    key.fill(0);
  });

  it("a revoke whose DELETE fails stays out of every rotation, and nothing rotates until it lands", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const stays = await approve(0xc1, "breq_a");
    const gone = await approve(0xc2, "breq_b");
    const other = await approve(0xc3, "breq_c");
    let failDelete = true;
    intercept((method, path) => {
      if (failDelete && method === "DELETE" && path.endsWith(`/${gone.bridge_id}`)) {
        failDelete = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
    await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(/Disconnect it again/);

    await expect(transport.bridges.revoke(other.bridge_id)).rejects.toThrow(/Disconnect it again/);
    expect(server.sharedKeyVersion()).toBe(1);

    await transport.bridges.revoke(gone.bridge_id);

    expect(server.sharedKeyVersion()).toBe(2);
    expect(server.bridges.find((b) => b.bridge_id === gone.bridge_id)?.shared_key_version).toBe(1);
    expect(server.bridges.find((b) => b.bridge_id === stays.bridge_id)?.shared_key_version).toBe(2);
  });

  it("a revoke whose unpin fails stays out of every rotation, and nothing rotates until it lands", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const stays = await approve(0xc4, "breq_a");
    const gone = await approve(0xc5, "breq_b");
    const other = await approve(0xc6, "breq_c");
    let failUnpin = true;
    intercept((method, path) => {
      if (failUnpin && method === "POST" && path.endsWith("/notes/batch")) {
        failUnpin = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
    await expect(transport.bridges.revoke(gone.bridge_id)).rejects.toThrow(/Disconnect it again/);

    await expect(transport.bridges.revoke(other.bridge_id)).rejects.toThrow(/Disconnect it again/);
    expect(server.sharedKeyVersion()).toBe(1);

    await transport.bridges.revoke(gone.bridge_id);

    expect(server.sharedKeyVersion()).toBe(2);
    expect(server.bridges.find((b) => b.bridge_id === gone.bridge_id)?.shared_key_version).toBe(1);
    expect(server.bridges.find((b) => b.bridge_id === stays.bridge_id)?.shared_key_version).toBe(2);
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
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/Disconnect it again/);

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
    let failRotation = true;
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      const b = body as { rotation?: unknown };
      if (b.rotation !== undefined && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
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

  it("an other tab's rotation turns a save and an accept of an open note into a conflict", async () => {
    const key = await contentKey();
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
          ((c.body?.snapshot ?? c.body?.materialized_snapshot) as { seal_key: number }).seal_key,
      );
    expect(sealed).toEqual([2]);
    other.lock();
    key.fill(0);
  });

  it("while an owed rotation keeps failing, un-sharing goes through and a shared rename does not", async () => {
    const stuck = await transport.notes.createNote({ body: "x", path: "work/a" });
    const renamed = await transport.notes.createNote({ body: "y", path: "work/b" });
    const more = await transport.notes.createNote({ body: "z", path: "more/c" });
    await transport.folders.settings.set("work", "shared");
    await transport.folders.settings.set("more", "shared");
    await approve(0xd6, "breq_a");
    const victim = await approve(0xd7, "breq_b");
    const row = server.notes.get(stuck.note_id);
    if (!row) throw new Error("note missing");
    row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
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
    await approve(0xd8, "breq_a");
    const victim = await approve(0xd9, "breq_b");
    const row = server.notes.get(stuck.note_id);
    if (!row) throw new Error("note missing");
    row.snapshot = { ...row.snapshot, payload: "bm90IGFuIGVudmVsb3Bl" };
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);

    await transport.folders.settings.set("work/secret", "private");
    await transport.folders.settings.set("team", "shared");

    expect(server.notes.get(team.note_id)?.access).toBe("shared");
    expect(server.sharedKeyVersion()).toBe(1);
  });

  it("a new note takes its level from the rules read after an owed rotation", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0xda, "breq_a");
    const victim = await approve(0xdb, "breq_b");
    let failRotation = true;
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      if ((body as { rotation?: unknown }).rotation !== undefined && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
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

  it("finishes an owed rotation before an accept under a shared key, with no save first", async () => {
    const key = await contentKey();
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0xdc, "breq_a");
    const victim = await approve(0xdd, "breq_b");
    let failRotation = true;
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      if ((body as { rotation?: unknown }).rotation !== undefined && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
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
    expect(server.sharedKeyVersion()).toBe(2);
    key.fill(0);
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
    let failRotation = true;
    let oweRotation = false;
    intercept((method, path, body) => {
      if (method === "DELETE" && path.endsWith(`/${victim.bridge_id}`)) {
        return new Response(null, { status: 204 });
      }
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      const rotating = (body as { rotation?: unknown }).rotation !== undefined;
      if (rotating && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      if (!rotating && oweRotation) {
        oweRotation = false;
        return rotationOwed();
      }
      return null;
    });
    // The rotation would rewrite the pins itself; only the unpin is left.
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
    const wrapped = server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped;
    transport.lock();
    transport = await unlocked();
    await transport.notes.list();

    oweRotation = true;
    await transport.folders.settings.set("later", "shared").catch(() => undefined);

    expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped).toBe(wrapped);
  });

  it("a revoked bridge's key listed under another id gets no wrap", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0x61, "breq_a");
    const victim = await approve(0x62, "breq_b");
    const wrappedFor: string[] = [];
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
      if (method === "POST" && path.endsWith("/notes/batch")) {
        const r = (body as { rotation?: { wraps: Array<{ pairing_id: string }> } }).rotation;
        for (const w of r?.wraps ?? []) wrappedFor.push(w.pairing_id);
      }
      return null;
    });

    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not approve/);

    expect(wrappedFor).not.toContain("pair_evil");
  });

  /** Revoke `victim` with the DELETE answered but the rotation failing once,
   *  then serve the pins from before the unpin again, at the same version. */
  async function revokeThenReplayPins(victim: string): Promise<{ oweRotation: () => void }> {
    // This server goes on listing the revoked bridge, so it cannot also insist
    // that a rotation wraps for every bridge it lists.
    server.requireExactBridges(false);
    const beforeUnpin = server.docs.get("bridges");
    if (!beforeUnpin) throw new Error("no bridges document");
    let failRotation = true;
    let owe = false;
    intercept((method, path, body) => {
      if (method === "DELETE" && path.endsWith(`/${victim}`)) {
        return new Response(null, { status: 204 });
      }
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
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
    await expect(transport.bridges.revoke(victim)).rejects.toThrow(/did not finish/);
    const current = server.docs.get("bridges");
    server.docs.set(
      "bridges",
      await reboundDoc(server, SECRET, "bridges", beforeUnpin, current?.version ?? 1),
    );
    return { oweRotation: () => (owe = true) };
  }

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
    await transport.unlock({
      passphrase: "correct horse battery staple",
      accountId: "ACRN-TEST-0001",
      kdfParams: KDF,
    });
    replay.oweRotation();
    await transport.folders.settings.set("later", "shared").catch(() => undefined);

    expect(server.bridges.find((b) => b.bridge_id === victim.bridge_id)?.wrapped).toBe(wrapped);
  });

  it("re-approves a bridge after a revoke", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const first = await approve(0xb1, "breq_a");
    await transport.bridges.revoke(first.bridge_id);
    const second = await approve(0xb2, "breq_b");
    expect(server.bridges.find((b) => b.bridge_id === second.bridge_id)?.shared_key_version).toBe(
      2,
    );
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
    expect(server.bridges.find((b) => b.bridge_id === again.bridge_id)?.shared_key_version).toBe(3);
  });

  it("finishes an owed rotation before sharing anything new", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.notes.createNote({ body: "y", path: "later/b" });
    await transport.folders.settings.set("work", "shared");
    const first = await approve(0x61, "breq_o");
    // The revoke lands, but the rotation after it never ran (a closed tab).
    const b = server.bridges.find((x) => x.bridge_id === first.bridge_id);
    if (b) b.revoked_at = "2026-10-10T00:00:00Z";
    await transport.folders.settings.set("later", "shared");
    expect(server.sharedKeyVersion()).toBe(2);
    expect(server.notes.size).toBeGreaterThan(0);
    for (const n of server.notes.values()) {
      if (n.access !== "private") expect(n.seal_key).toBe(2);
    }
  });

  /** Every `shared_rules` payload sent since `from` that opens under shared key `version`. */
  function sharedRulesUnder(key: Uint8Array, version: number, from: number): string[] {
    const shared = sharedKeyFor(key, version);
    return server.calls.slice(from).flatMap((c) => {
      if (c.path !== "/notes/batch") return [];
      const docs = (c.body?.docs ?? []) as ReadonlyArray<{ name: string; payload: string }>;
      return docs
        .filter((d) => d.name === "shared_rules")
        .filter((d) => {
          try {
            decryptEnvelope(
              d.payload,
              shared,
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

  it("while an owed rotation keeps failing, an un-share writes no rules under the old key", async () => {
    const key = await contentKey();
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.notes.createNote({ body: "z", path: "more/c" });
    await transport.folders.settings.set("work", "shared");
    await transport.folders.settings.set("more", "shared");
    await approve(0xe1, "breq_a");
    const victim = await approve(0xe2, "breq_b");
    intercept((method, path, body) =>
      method === "POST" &&
      path.endsWith("/notes/batch") &&
      (body as { rotation?: unknown }).rotation !== undefined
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

  it("finishes an owed rotation before sharing a folder with no notes in it", async () => {
    const key = await contentKey();
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    await approve(0xe3, "breq_a");
    const victim = await approve(0xe4, "breq_b");
    let failRotation = true;
    intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/notes/batch")) return null;
      if ((body as { rotation?: unknown }).rotation !== undefined && failRotation) {
        failRotation = false;
        return json(500, { code: "internal", message: "down" });
      }
      return null;
    });
    await expect(transport.bridges.revoke(victim.bridge_id)).rejects.toThrow(/did not finish/);
    const from = server.calls.length;

    await transport.folders.settings.set("empty", "shared");

    expect(server.sharedKeyVersion()).toBe(2);
    expect(sharedRulesUnder(key, 1, from)).toEqual([]);
    key.fill(0);
  });

  it("an accept does not reuse a note's cached metadata when the server lists it under another key", async () => {
    const key = await contentKey();
    const target = await transport.notes.createNote({
      body: "private before",
      path: "journal/day",
    });
    await transport.notes.list();
    const row = server.notes.get(target.note_id);
    if (!row) throw new Error("note missing");
    // Only the row names key 1; its metadata and head are still under the
    // content key. The repair batch the re-list sends is refused.
    row.seal_key = 1;
    intercept((method, path) =>
      method === "POST" && path.endsWith("/notes/batch")
        ? json(500, { code: "internal", message: "down" })
        : null,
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
    const key = await contentKey();
    const target = await transport.notes.createNote({
      body: "private before",
      path: "journal/day",
    });
    await transport.notes.list();
    let served = false;
    intercept((method, path) => {
      if (served || method !== "GET" || !path.endsWith(`/notes/${target.note_id}`)) return null;
      served = true;
      return json(200, {
        note_id: target.note_id,
        snapshot_id: "junk-snap",
        ciphertext: "bm90IGFuIGVudmVsb3Bl",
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

  const acceptKeys = () =>
    server.calls
      .filter((c) => c.path === "/proposals/prop_1/accept")
      .map((c) => (c.body?.materialized_snapshot as { seal_key: number }).seal_key);

  it("reads codes the way people type them", () => {
    expect(normaliseCode("kg48s 00qzx")).toBe("KG48S-00QZX");
    expect(normaliseCode("KG48S-OOQZX")).toBe("KG48S-00QZX");
    expect(normaliseCode("too short")).toBeNull();
  });
});
