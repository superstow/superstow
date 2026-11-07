/**
 * A move whose answer never arrives leaves the old place to vouch.
 *
 * Spec 202's decision: a note's last private place comes only from this device's own
 * writes. But `gate.wrote` runs only once the batch has answered. A batch can land
 * with no answer (the server drops it, or the client's 120 s locked-write timeout
 * fires: `LOCKED_WRITE_TIMEOUT_MS` says "Abandoned, it may still land"). Then the
 * record keeps the place from before the move.
 *
 * Attack:
 *  1. This device (D) creates a note at own/a; own/ is private. Record place: own/a.
 *  2. D moves it to priv/b (private). The server applies the batch, answers 502.
 *     The honest row is now priv/b, key 0, written by D. D's record still says own/a.
 *  3. On another device (E), which sees the note at priv/b, the person shares own/.
 *     The note is not in own/, so it stays private on key 0.
 *  4. The server, with a connected bridge, lists the note to D under the shared key
 *     (metadata the bridge sealed: own/a). D never saw the honest priv/b row.
 *  5. G9: D last saw it private, the listing says key 1, and the person's own rules
 *     share own/a, "the place this device last wrote it at". So D vouches, and seals
 *     the reviewer's typed accept text / new details under key 1.
 *
 */
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams, Proposal } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import {
  adForNoteMeta,
  adForProposal,
  decryptEnvelope,
  deriveKek,
  encryptEnvelope,
  sharedKeyFor,
  unwrapContentKey,
} from "@/lib/crypto";
import { decodeMeta, encodeMeta } from "@/lib/notes/sealed-meta";
import { createTestSessionStore } from "@/lib/session/store";
import { createHttpTransport } from "@/lib/transport/http";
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
const PASSPHRASE = "correct horse battery staple";
const ACCOUNT = "ACRN-TEST-0001";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Wrap the fake server: `answer` sees each request first, and may call the server. */
function intercept(
  answer: (
    method: string,
    path: string,
    body: unknown,
    inner: () => Promise<Response>,
  ) => Promise<Response | null> | Response | null,
): () => void {
  const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
  const inner = spy.getMockImplementation();
  if (!inner) throw new Error("fake server not installed");
  spy.mockImplementation(async (input, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const path = new URL(String(input)).pathname;
    return (await answer(method, path, body, () => inner(input, init))) ?? inner(input, init);
  });
  return () => spy.mockImplementation(inner);
}

describe("a move that lands with no answer keeps the old place", () => {
  let server: FakeServer;
  let mine: Transport;
  let other: Transport;
  const records = [new Map<string, string>(), new Map<string, string>()];

  async function device(index: number): Promise<Transport> {
    const data = records[index] as Map<string, string>;
    const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
    const tab = createHttpTransport({
      api,
      draftBackend: {} as never,
      deviceBackend: {
        get: (k: string) => Promise.resolve(data.get(k)),
        set: (k: string, v: string) => {
          data.set(k, v);
          return Promise.resolve();
        },
        delete: (k: string) => {
          data.delete(k);
          return Promise.resolve();
        },
      },
    } as Parameters<typeof createHttpTransport>[0]);
    await tab.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
    return tab;
  }

  async function contentKey(): Promise<Uint8Array> {
    const door = server.wraps[0];
    if (!door) throw new Error("no door");
    return unwrapContentKey(
      door.wrapped_key,
      await deriveKek(PASSPHRASE, door.kdf_params),
      ACCOUNT,
    );
  }

  beforeEach(async () => {
    for (const r of records) r.clear();
    server = installFakeServer(KDF);
    mine = await device(0);
  });
  afterEach(() => {
    mine.lock();
    other?.lock();
    vi.restoreAllMocks();
  });

  /** Steps 1 to 4. Returns the note id. */
  async function setUp(lose = true): Promise<string> {
    const note = await mine.notes.createNote({ body: "secret", path: "own/a" });
    await mine.notes.list();
    const id = note.note_id;

    // 2. The move lands; its answer does not.
    let landed = false;
    const stop = intercept(async (method, path, _body, inner) => {
      if (method !== "POST" || !path.endsWith("/notes/batch") || landed) return null;
      const res = await inner();
      landed = res.ok;
      return lose ? json(502, { code: "server_error", message: "bad gateway" }) : res;
    });
    const moved = await mine.notes.updateMetadata(id, { path: "priv/b" }).then(
      () => "answered",
      (e: Error) => `failed: ${e.message}`,
    );
    stop();
    expect(landed).toBe(true);
    expect(moved).toBe(lose ? "failed: bad gateway" : "answered");

    // The honest row is the one this device just wrote, at priv/b, key 0.
    const key = await contentKey();
    const row = server.notes.get(id);
    if (!row?.meta) throw new Error("no row");
    expect(row.seal_key ?? 0).toBe(0);
    expect(decodeMeta(decryptEnvelope(row.meta, key, adForNoteMeta(id))).path).toBe("priv/b");

    // 3. The person shares own/ on another device, which sees the note at priv/b.
    other = await device(1);
    await other.notes.list();
    await other.folders.settings.set("own", "shared");
    expect(server.notes.get(id)?.seal_key ?? 0).toBe(0);

    // 4. A connected bridge seals the note's metadata under key 1; the server lists that.
    Object.assign(row, {
      meta: encryptEnvelope(
        encodeMeta({ path: "own/a", frontmatter: {}, structure: null }),
        sharedKeyFor(key, 1),
        adForNoteMeta(id),
      ),
      seal_key: 1,
      access: "shared",
    });
    await mine.notes.list();
    await mine.folders.dirs.list().catch(() => undefined);
    key.fill(0);
    return id;
  }

  async function acceptKeys(id: string): Promise<number[]> {
    const key = await contentKey();
    const keys: number[] = [];
    const stop = intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/proposals/prop_1/accept")) return null;
      keys.push(
        (body as { materialized_snapshot: { seal_key: number } }).materialized_snapshot.seal_key,
      );
      return json(200, { proposal_id: "prop_1", status: "accepted" });
    });
    const proposal = {
      proposal_id: "prop_1",
      target_note_id: id,
      pairing_id: "pair_1",
      nonce: "",
      associated_data: "",
      status: "pending",
      created_at: "2026-10-08T00:00:00Z",
      resolved_at: null,
      resolution_reason_ciphertext: null,
      body_ciphertext: encryptEnvelope(
        new TextEncoder().encode("edit"),
        key,
        adForProposal("prop_1", "pair_1"),
      ),
    } as unknown as Proposal;
    await mine.proposals
      .accept({ proposal, body: "edit" } as never, { body: "my private edit" })
      .catch(() => undefined);
    stop();
    key.fill(0);
    return keys;
  }

  it("control: the same move with its answer, and the accept stays on key 0", async () => {
    const id = await setUp(false);
    expect((await acceptKeys(id)).filter((k) => k > 0)).toEqual([]);
  });

  it("an accept with what the reviewer typed is not sealed under the shared key", async () => {
    const id = await setUp();
    const key = await contentKey();
    const keys: number[] = [];
    const stop = intercept((method, path, body) => {
      if (method !== "POST" || !path.endsWith("/proposals/prop_1/accept")) return null;
      keys.push(
        (body as { materialized_snapshot: { seal_key: number } }).materialized_snapshot.seal_key,
      );
      return json(200, { proposal_id: "prop_1", status: "accepted" });
    });
    const proposal = {
      proposal_id: "prop_1",
      target_note_id: id,
      pairing_id: "pair_1",
      nonce: "",
      associated_data: "",
      status: "pending",
      created_at: "2026-10-08T00:00:00Z",
      resolved_at: null,
      resolution_reason_ciphertext: null,
      body_ciphertext: encryptEnvelope(
        new TextEncoder().encode("edit"),
        key,
        adForProposal("prop_1", "pair_1"),
      ),
    } as unknown as Proposal;
    await mine.proposals
      .accept({ proposal, body: "edit" } as never, { body: "my private edit" })
      .catch(() => undefined);
    stop();
    expect(keys.filter((k) => k > 0)).toEqual([]);
    key.fill(0);
  });

  it("new details are not sealed under the shared key", async () => {
    const id = await setUp();
    const before = server.notes.get(id)?.meta;
    await mine.notes
      .updateMetadata(id, { frontmatter: { private: "my new detail" } })
      .catch(() => undefined);
    const row = server.notes.get(id);
    expect(row?.meta).toBe(before);
  });
});
