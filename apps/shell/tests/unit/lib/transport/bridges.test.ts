/**
 * The web transport's side of bridges: what a share does to a note's key,
 * approving a bridge by its code, and rotating the shared key on revoke.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import { fingerprintOf } from "@/lib/crypto";
import { createTestSessionStore } from "@/lib/session/store";
import { createHttpTransport, normaliseCode } from "@/lib/transport/http";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";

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

describe("bridges in the web transport", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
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

    const bridge = await transport.bridges.approve(found as NonNullable<typeof found>);
    expect(bridge.fingerprint).toBe(real.fingerprint);
    const stored = server.bridges[0];
    expect(stored?.wrapped.split(".")).toHaveLength(2);

    await expect(
      transport.bridges.approve({
        request_id: "breq_b",
        public_key: other.b64,
        fingerprint: real.fingerprint,
        label: "x",
        created_at: "",
        expires_at: "",
        source_ip: null,
        from_this_address: false,
      }),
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
      await transport.bridges.approve(r as NonNullable<typeof r>);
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
    return transport.bridges.approve(r as NonNullable<typeof r>);
  }

  it("never wraps the next key for a bridge the server added to the list", async () => {
    await transport.notes.createNote({ body: "x", path: "work/a" });
    await transport.folders.settings.set("work", "shared");
    const first = await approve(0x41, "breq_x");
    server.injectBridge(bridgeKey(0x42).b64);
    await expect(transport.bridges.revoke(first.bridge_id)).rejects.toThrow(/did not approve/);
    expect(server.bridges.find((b) => b.bridge_id === "pair_injected")?.wrapped).toBe("");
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

  it("reads codes the way people type them", () => {
    expect(normaliseCode("kg48s 00qzx")).toBe("KG48S-00QZX");
    expect(normaliseCode("KG48S-OOQZX")).toBe("KG48S-00QZX");
    expect(normaliseCode("too short")).toBeNull();
  });
});
