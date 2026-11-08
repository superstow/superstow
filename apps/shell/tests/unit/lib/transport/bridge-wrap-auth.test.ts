/**
 * Every wrap this browser makes is tagged with the approval secret the bridge gave
 * it, so a bridge can tell it from one the server made. The wraps are opened here by
 * a small second implementation on node:crypto, not by the code that made them, and
 * the vectors are the ones the bridge's Rust tests open too.
 */

import {
  createDecipheriv,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
} from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import {
  adForVaultDoc,
  decryptEnvelope,
  deriveKek,
  encryptEnvelope,
  fingerprintOf,
  sealSharedKeyForBridge,
  sharedKeyFor,
  unwrapContentKey,
} from "@/lib/crypto";
import { decodeBridges } from "@/lib/folders/vault-docs";
import { createTestSessionStore } from "@/lib/session/store";
import { createHttpTransport } from "@/lib/transport/http";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";

const vectors = JSON.parse(
  readFileSync(resolve(process.cwd(), "../../fixtures/bridge-wrap-auth-vectors.json"), "utf8"),
) as {
  readonly account_id: string;
  readonly key_version: number;
  readonly approval_secret: string;
  readonly bridge_secret_key_hex: string;
  readonly bridge_public_key_hex: string;
  readonly shared_key_hex: string;
  readonly ad_hex: string;
  readonly auth_key_hex: string;
  readonly tag_hex: string;
  readonly rust_sealed: string;
  readonly ts_sealed: string;
};

const fromHex = (hex: string) => Buffer.from(hex, "hex");
const SECRET_KEY = fromHex(vectors.bridge_secret_key_hex);
const PUBLIC_KEY = fromHex(vectors.bridge_public_key_hex);
const APPROVAL = vectors.approval_secret;

const adFor = (account: string, version: number) => {
  const v = Buffer.alloc(4);
  v.writeUInt32BE(version);
  return Buffer.concat([Buffer.from(account), v, Buffer.from([0x0c])]);
};

/** What the bridge does: open the box, then check the tag. Null if either fails. */
function bridgeOpens(
  sealed: string,
  account: string,
  version: number,
  approval = APPROVAL,
): Buffer | null {
  const [ephB64, envelope] = sealed.split(".") as [string, string];
  const eph = Buffer.from(ephB64, "base64url");
  const shared = diffieHellman({
    privateKey: createPrivateKey({
      key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), SECRET_KEY]),
      format: "der",
      type: "pkcs8",
    }),
    publicKey: createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b656e032100", "hex"), eph]),
      format: "der",
      type: "spki",
    }),
  });
  const wrapKey = Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      Buffer.concat([eph, PUBLIC_KEY]),
      Buffer.from("superstow:bridge-wrap:v1"),
      32,
    ),
  );
  const ad = adFor(account, version);
  let opened: Uint8Array;
  try {
    opened = decryptEnvelope(envelope, wrapKey, ad);
  } catch {
    return null;
  }
  if (opened.length !== 64) return null;
  const key = Buffer.from(opened.subarray(0, 32));
  const tag = Buffer.from(opened.subarray(32));
  const authKey = Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(approval),
      Buffer.alloc(0),
      Buffer.from("superstow:bridge-wrap-auth:v1"),
      32,
    ),
  );
  const want = createHmac("sha256", authKey).update(ad).update(PUBLIC_KEY).update(key).digest();
  return want.equals(tag) ? key : null;
}

describe("the shared vectors", () => {
  it("the auth key and the tag are what node:crypto computes", () => {
    const ad = fromHex(vectors.ad_hex);
    expect(adFor(vectors.account_id, vectors.key_version).equals(ad)).toBe(true);
    const authKey = Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(APPROVAL),
        Buffer.alloc(0),
        Buffer.from("superstow:bridge-wrap-auth:v1"),
        32,
      ),
    );
    expect(authKey.toString("hex")).toBe(vectors.auth_key_hex);
    const tag = createHmac("sha256", authKey)
      .update(ad)
      .update(PUBLIC_KEY)
      .update(fromHex(vectors.shared_key_hex))
      .digest("hex");
    expect(tag).toBe(vectors.tag_hex);
  });

  it("both pinned wraps open and verify, and a wrap made now does too", () => {
    const made = sealSharedKeyForBridge(
      PUBLIC_KEY,
      fromHex(vectors.shared_key_hex),
      vectors.account_id,
      vectors.key_version,
      APPROVAL,
    );
    for (const sealed of [vectors.rust_sealed, vectors.ts_sealed, made]) {
      const opened = bridgeOpens(sealed, vectors.account_id, vectors.key_version);
      expect(opened?.toString("hex")).toBe(vectors.shared_key_hex);
      expect(
        bridgeOpens(sealed, vectors.account_id, vectors.key_version, "ZZZZZZZZZZZZZZZZ"),
      ).toBeNull();
    }
  });
});

const KDF: KdfParams = {
  algorithm: "argon2id",
  v: 19,
  t: 2,
  m: 19456,
  p: 1,
  salt: "AAECAwQFBgcICQoLDA0ODw==",
};
const ACCOUNT = "ACRN-TEST-0001";
const PASSPHRASE = "correct horse battery staple";

describe("a stored pin", () => {
  const stored = (pin: unknown) =>
    new TextEncoder().encode(JSON.stringify({ v: 3, shared_key_version: 1, pins: [pin] }));

  it("with a secret of the right form is read back with it", () => {
    const pin = { bridge_id: "pair_a", key: PUBLIC_KEY.toString("base64url"), auth: APPROVAL };
    expect(decodeBridges(stored(pin)).pins).toEqual([pin]);
  });

  it("with a missing or malformed secret makes the document malformed", () => {
    const key = PUBLIC_KEY.toString("base64url");
    for (const pin of [
      { bridge_id: "pair_a", key },
      { bridge_id: "pair_a", key, auth: 7 },
      { bridge_id: "pair_a", key, auth: "short" },
      { bridge_id: "pair_a", key, auth: APPROVAL.toLowerCase() },
    ]) {
      expect(() => decodeBridges(stored(pin))).toThrow(/malformed/);
    }
  });
});

describe("what the browser sends", () => {
  let server: FakeServer;
  let transport: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    server.requireExactBridges();
    const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
    transport = createHttpTransport({ api, draftBackend: {} as never });
    await transport.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
  });
  afterEach(() => {
    transport.lock();
    vi.restoreAllMocks();
  });

  async function contentKey(): Promise<Uint8Array> {
    const door = server.wraps[0];
    if (!door) throw new Error("the account has no door");
    const kek = await deriveKek(PASSPHRASE, door.kdf_params);
    return unwrapContentKey(door.wrapped_key, kek, ACCOUNT);
  }

  async function approveTheVectorBridge() {
    const b64 = PUBLIC_KEY.toString("base64url");
    const fingerprint = fingerprintOf(PUBLIC_KEY);
    server.addBridgeRequest({ request_id: "breq_v", public_key: b64, fingerprint, label: "v" });
    const request = await transport.bridges.find(fingerprint);
    if (!request) throw new Error("not found");
    return transport.bridges.approve(request, APPROVAL);
  }

  /** Every request the fake was sent, whole: address, headers and body. */
  const everyRequest = (): string[] =>
    (globalThis.fetch as unknown as MockInstance<typeof fetch>).mock.calls.map(([input, init]) =>
      JSON.stringify({
        url: String(input),
        method: init?.method,
        headers: init?.headers,
        body: init?.body,
      }),
    );

  it("an approve's wrap is one the bridge accepts, for the current key", async () => {
    await transport.folders.settings.set("work", "shared");
    const bridge = await approveTheVectorBridge();

    const row = server.bridges.find((b) => b.bridge_id === bridge.bridge_id);
    const opened = bridgeOpens(row?.wrapped as string, ACCOUNT, 1);

    expect(opened?.equals(Buffer.from(sharedKeyFor(await contentKey(), 1)))).toBe(true);
  });

  it("a rotation's wrap is one too, for the next key, and the pin holds the secret", async () => {
    await transport.folders.settings.set("work", "shared");
    const kept = await approveTheVectorBridge();
    const k = new Uint8Array(32).fill(0x11);
    const other = fingerprintOf(k);
    server.addBridgeRequest({
      request_id: "breq_o",
      public_key: Buffer.from(k).toString("base64url"),
      fingerprint: other,
      label: "o",
    });
    const request = await transport.bridges.find(other);
    if (!request) throw new Error("not found");
    const gone = await transport.bridges.approve(request, "0123456789ABCDEF");

    await transport.bridges.revoke(gone.bridge_id);

    const row = server.bridges.find((b) => b.bridge_id === kept.bridge_id);
    const opened = bridgeOpens(row?.wrapped as string, ACCOUNT, 2);
    expect(opened?.equals(Buffer.from(sharedKeyFor(await contentKey(), 2)))).toBe(true);

    const doc = server.docs.get("bridges");
    if (!doc) throw new Error("no document");
    const pins = decodeBridges(
      decryptEnvelope(doc.payload, await contentKey(), adForVaultDoc("bridges", doc.version)),
    ).pins;
    expect(pins).toEqual([
      { bridge_id: kept.bridge_id, key: PUBLIC_KEY.toString("base64url"), auth: APPROVAL },
    ]);
  });

  it("the secret never reaches the server, by any request it saw", async () => {
    await transport.folders.settings.set("work", "shared");
    const note = await transport.notes.createNote({ body: "x", path: "work/a" });
    const bridge = await approveTheVectorBridge();
    await transport.notes.updateMetadata(note.note_id, { path: "work/b" });
    await transport.bridges.list();

    await transport.bridges.revoke(bridge.bridge_id);
    await transport.notes.list();

    const seen = everyRequest();
    expect(seen.length).toBeGreaterThan(5);
    expect(seen.some((r) => r.includes("/bridges/requests"))).toBe(true);
    expect(seen.some((r) => r.includes("/approve"))).toBe(true);
    for (const request of seen) {
      expect(request).not.toContain(APPROVAL);
    }
    // Its bytes too, in the spellings a body could carry them.
    const encoded = Buffer.from(APPROVAL).toString("base64");
    for (const request of seen) {
      expect(request).not.toContain(encoded);
    }
  });

  it("a whole typed code finds nothing and sends nothing: only a fingerprint is looked up", async () => {
    const sent = everyRequest().length;

    expect(await transport.bridges.find(`KG48S-00QZX-${APPROVAL}`)).toBeNull();

    expect(everyRequest().length).toBe(sent);
  });

  it("an approve with no secret is refused before anything is pinned or sent", async () => {
    const b64 = PUBLIC_KEY.toString("base64url");
    const fingerprint = fingerprintOf(PUBLIC_KEY);
    server.addBridgeRequest({ request_id: "breq_v", public_key: b64, fingerprint, label: "v" });
    const request = await transport.bridges.find(fingerprint);
    if (!request) throw new Error("not found");
    const sent = everyRequest().length;

    await expect(transport.bridges.approve(request, "")).rejects.toThrow(/not complete/);

    expect(everyRequest().length).toBe(sent);
    expect(server.docs.get("bridges")).toBeUndefined();
  });

  it("a bridge connected before approval secrets gets no wrap, until it is disconnected and approved again", async () => {
    await transport.folders.settings.set("work", "shared");
    const old = await approveTheVectorBridge();
    const key = await contentKey();
    // The same bridge in a document from before pins held a secret.
    const doc = server.docs.get("bridges");
    if (!doc) throw new Error("no document");
    doc.payload = encryptEnvelope(
      new TextEncoder().encode(
        JSON.stringify({
          v: 2,
          shared_key_version: 1,
          pins: [{ bridge_id: old.bridge_id, key: PUBLIC_KEY.toString("base64url") }],
        }),
      ),
      key,
      adForVaultDoc("bridges", doc.version),
    );
    expect(
      decodeBridges(decryptEnvelope(doc.payload, key, adForVaultDoc("bridges", doc.version))),
    ).toEqual({
      sharedKeyVersion: 1,
      pins: [],
    });
    const row = server.bridges.find((b) => b.bridge_id === old.bridge_id);
    const before = row?.wrapped;

    // Another bridge comes and goes, which owes a rotation: the old one is told about.
    const k = new Uint8Array(32).fill(0x13);
    const other = fingerprintOf(k);
    server.addBridgeRequest({
      request_id: "breq_o",
      public_key: Buffer.from(k).toString("base64url"),
      fingerprint: other,
      label: "o",
    });
    const request = await transport.bridges.find(other);
    if (!request) throw new Error("not found");
    const second = await transport.bridges.approve(request, "0123456789ABCDEF");
    await expect(transport.bridges.revoke(second.bridge_id)).rejects.toThrow(
      /did not approve.*disconnect it and approve it again/,
    );
    expect(row?.wrapped).toBe(before);
    expect(server.sharedKeyVersion()).toBe(1);

    // What the person does: a Disconnect needs no pin, and the rotation then lands.
    await transport.bridges.revoke(old.bridge_id);
    expect(server.sharedKeyVersion()).toBe(2);
    expect(row?.wrapped).toBe(before);
    expect(row?.revoked_at).not.toBeNull();
  });
});
