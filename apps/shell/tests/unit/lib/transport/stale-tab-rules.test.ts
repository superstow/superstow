/**
 * G9 vouches with this tab's rules, which can be below the mark
 * another tab of this device has already put in the record.
 *
 * `vouched` asks `state.behind === null` and `levelOf(place)`. `behind` is only set by a
 * read of the documents in this tab; `levelOf` uses this tab's `rules.value`. A save
 * (and Keep mine's `overwriting` read) reads no documents. It does
 * sync the record, so it learns from another tab that the note is private again, but
 * still judges the place by the rules this tab last read, from before the un-share.
 *
 * Attack (one device, two tabs A and B, same device record):
 *  1. A creates a note at own/a (own/ private). B shares own/; the note goes to key 1 (B's re-seal). A lists, reads the rules (own/ shared)
 *     and opens the note under key 1.
 *  2. The person, in tab B, un-shares own/. B re-seals the note to key 0 and records
 *     its place own/a (B's own write, private under B's fresh rules).
 *  3. The server replays the key-1 row and head of the note that B wrote in step 1.
 *  4. The person types in tab A. A's save syncs the record (note private again, the
 *     access_rules mark now above A's rules), and G9 vouches by A's stale rules, so the
 *     text goes under key 1.

 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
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

describe("a save in a tab whose rules are older than the record", () => {
  let server: FakeServer;
  let a: Transport;
  let b: Transport;
  const record = new Map<string, string>();

  async function tab(): Promise<Transport> {
    const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
    const t = createHttpTransport({
      api,
      draftBackend: {} as never,
      deviceBackend: {
        get: (k: string) => Promise.resolve(record.get(k)),
        set: (k: string, v: string) => {
          record.set(k, v);
          return Promise.resolve();
        },
        delete: (k: string) => {
          record.delete(k);
          return Promise.resolve();
        },
      },
    } as Parameters<typeof createHttpTransport>[0]);
    await t.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
    return t;
  }

  beforeEach(async () => {
    record.clear();
    server = installFakeServer(KDF);
    a = await tab();
    b = await tab();
  });
  afterEach(() => {
    a.lock();
    b.lock();
    vi.restoreAllMocks();
  });

  async function run(replay: boolean, readFirst = false): Promise<number[]> {
    const note = await a.notes.createNote({ body: "secret", path: "own/a" });
    await a.notes.list();
    const id = note.note_id;
    // 1. Shared in tab B; tab A sees it shared and opens it.
    await b.notes.list();
    await b.folders.settings.set("own", "shared");
    const row = server.notes.get(id);
    if (!row) throw new Error("no row");
    expect(row.seal_key).toBe(1);
    const sharedRow = { meta: row.meta, snapshot: { ...row.snapshot } };
    await a.notes.list();
    await a.folders.settings.list();
    await new Promise((r) => setTimeout(r, 50));
    const opened = await a.notes.readBody(id, { fresh: true, opened: true });

    // 2. Un-shared in tab B.
    await b.notes.list();
    await b.folders.settings.set("own", "private");
    expect(server.notes.get(id)?.seal_key ?? 0).toBe(0);

    // 3. The server replays B's key-1 row and head.
    if (replay) Object.assign(row, { ...sharedRow, seal_key: 1, access: "shared" });
    // Control: tab A reads the documents first, so its rules are the record's.
    if (readFirst) await a.folders.settings.list();
    server.calls.length = 0;

    // 4. The person types in tab A.
    const r = await a.notes
      .patchBody(id, {
        body: `${opened.body} MY PRIVATE TYPING`,
        previousSnapshotId: opened.snapshotId,
        opCount: opened.opCount + 1,
      })
      .then(
        () => "saved",
        (e: Error) => `refused: ${e.message}`,
      );
    const seals = server.calls
      .filter((c) => c.method === "PATCH")
      .map((c) => (c.body?.snapshot as { seal_key?: number } | undefined)?.seal_key ?? 0);
    return seals;
  }

  it("control: tab A read the rules first, and nothing goes under the shared key", async () => {
    expect((await run(true, true)).filter((k) => k > 0)).toEqual([]);
  });

  it("with no replay: the typing is not sent under the shared key", async () => {
    expect((await run(false)).filter((k) => k > 0)).toEqual([]);
  });

  it("with the key-1 row replayed: the typing is not sent under the shared key", async () => {
    expect((await run(true)).filter((k) => k > 0)).toEqual([]);
  });
});
