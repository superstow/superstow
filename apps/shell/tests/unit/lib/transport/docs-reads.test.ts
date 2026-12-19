/**
 * How often a plain read fetches the vault documents (`GET /vault-docs`, with
 * `GET /account` for the shared key version beside it).
 *
 * Opening a note used to fetch both twice (its access line read the rules, its
 * proposals panel asked whether sharing was blocked), however recently they
 * had been read and whether anything had changed. They change only by a batch,
 * and every batch is announced on the event stream as `vault.changed`. So a
 * plain read reuses the last read while the stream is live and has announced
 * nothing since, and fetches again after an announcement, while the stream is
 * down, after this tab's own write, or once the last read is old.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryKv } from "@/lib/transport/idb-kv";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import {
  TEST_ACCOUNT as ACCOUNT,
  intercept,
  json,
  TEST_KDF as KDF,
  TEST_PASSPHRASE as PASSPHRASE,
  unlockedHttpTransport,
} from "./harness";

describe("plain reads of the vault documents", () => {
  let server: FakeServer;
  const record = new Map<string, string>();
  const open: Transport[] = [];
  // What the event stream has announced, or null while it is down.
  let heard: number | null = 0;
  // Set while this browser's storage refuses to keep the device record.
  let refuseRecord = false;

  async function tab(changes?: () => number | null): Promise<Transport> {
    const kept = createMemoryKv(record);
    const t = await unlockedHttpTransport({
      deviceBackend: {
        ...kept,
        set: (k, v) =>
          refuseRecord ? Promise.reject(new Error("storage refused")) : kept.set(k, v),
      },
      ...(changes ? { vaultChanges: changes } : {}),
    });
    open.push(t);
    return t;
  }

  const fetched = (path: "/vault-docs" | "/account") =>
    server.calls.filter((c) => c.method === "GET" && c.path === path).length;

  /** Fetches of both made by `run`, as [vault-docs, account]. */
  async function fetchesOf(run: () => Promise<unknown>): Promise<[number, number]> {
    const docs = fetched("/vault-docs");
    const account = fetched("/account");
    await run();
    return [fetched("/vault-docs") - docs, fetched("/account") - account];
  }

  /** What opening a note reads: the rules, the folders and the pending proposals. */
  const openNote = (t: Transport) =>
    Promise.all([
      t.folders.settings.list(),
      t.folders.dirs.list({ include_deleted: true }),
      t.proposals.list("pending"),
    ]);

  beforeEach(() => {
    record.clear();
    heard = 0;
    refuseRecord = false;
    server = installFakeServer(KDF);
  });
  afterEach(() => {
    for (const t of open.splice(0)) t.lock();
    vi.restoreAllMocks();
  });

  it("fetches once, then reuses it while nothing is announced", async () => {
    const t = await tab(() => heard);
    expect(await fetchesOf(() => openNote(t))).toEqual([1, 1]);
    for (let i = 0; i < 5; i++) expect(await fetchesOf(() => openNote(t))).toEqual([0, 0]);
  });

  it("reuses them for the access check a note listing runs", async () => {
    const t = await tab(() => heard);
    await openNote(t);
    const settled = () => new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      await fetchesOf(async () => {
        await t.notes.list();
        // The check runs behind the listing.
        await settled();
      }),
    ).toEqual([0, 0]);
    heard = 1;
    expect(
      await fetchesOf(async () => {
        await t.notes.list();
        await settled();
      }),
    ).toEqual([1, 1]);
  });

  it("fetches again after the stream announces a change", async () => {
    const t = await tab(() => heard);
    await openNote(t);
    heard = 1;
    expect(await fetchesOf(() => openNote(t))).toEqual([1, 1]);
    expect(await fetchesOf(() => openNote(t))).toEqual([0, 0]);
  });

  it("shows another device's change once it is announced", async () => {
    const a = await tab(() => heard);
    const b = await tab();
    expect(await a.folders.dirs.list()).toEqual([]);
    await b.folders.dirs.create("work");
    heard = 1;
    expect((await a.folders.dirs.list()).map((f) => f.folder_path)).toEqual(["work"]);
  });

  it("fetches every time while the stream is down", async () => {
    const t = await tab(() => heard);
    await openNote(t);
    heard = null;
    expect(await fetchesOf(() => openNote(t))).toEqual([1, 1]);
    expect(await fetchesOf(() => openNote(t))).toEqual([1, 1]);
  });

  it("fetches every time with no stream to listen to", async () => {
    const t = await tab();
    expect(await fetchesOf(() => t.folders.settings.list())).toEqual([1, 1]);
    expect(await fetchesOf(() => t.folders.settings.list())).toEqual([1, 1]);
  });

  it("fetches again after this tab's own write, which the stream does not echo", async () => {
    const t = await tab(() => heard);
    await openNote(t);
    await t.folders.dirs.create("work");
    expect(await fetchesOf(() => openNote(t))).toEqual([1, 1]);
    expect(await fetchesOf(() => openNote(t))).toEqual([0, 0]);
  });

  it.each<[string, (t: Transport) => Promise<unknown>, string[]]>([
    ["trashing a folder with a level", (t) => t.folders.dirs.delete("work"), ["idea:shared"]],
    [
      "renaming a note with a level",
      async (t) => {
        const note = (await t.notes.list()).find((n) => n.path === "idea");
        await t.notes.updateMetadata(note?.note_id ?? "", { path: "plan" });
      },
      ["plan:shared", "work:shared"],
    ],
    [
      "making a folder at the default level",
      (t) => t.folders.dirs.create("new", { stampDefault: true }),
      ["idea:shared", "new:shared", "work:shared"],
    ],
    [
      "a level whose answer was lost",
      async (t) => {
        intercept(async (_method, path, _body, send) => {
          if (path !== "/notes/batch") return null;
          await send();
          return json(502, { error: { code: "internal", message: "gone" } });
        });
        await expect(t.folders.settings.set("work", "trusted")).rejects.toThrow();
      },
      ["idea:shared", "work:trusted"],
    ],
    ["not for a write that leaves them", (t) => t.folders.dirs.create("plain"), []],
  ])("tells this tab to read the rules again: %s", async (_, write, expected) => {
    const t = await tab(() => heard);
    await t.folders.settings.setDefaultAccess("shared");
    await t.folders.settings.set("work", "shared");
    await t.notes.createNote({ body: "", path: "idea", stampDefault: true });
    await openNote(t);
    let told: Promise<string[]> | undefined;
    const stop = t.folders.settings.onWritten(() => {
      told = t.folders.settings
        .list()
        .then((rules) => rules.map((r) => `${r.folder_path}:${r.access}`).sort());
    });

    await write(t);

    expect((await told) ?? []).toEqual(expected);
    stop();
  });

  it("fetches again once the last read is old, whatever the stream says", async () => {
    const t = await tab(() => heard);
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    await openNote(t);
    now.mockReturnValue(start + 4 * 60_000);
    expect(await fetchesOf(() => openNote(t))).toEqual([0, 0]);
    now.mockReturnValue(start + 6 * 60_000);
    expect(await fetchesOf(() => openNote(t))).toEqual([1, 1]);
  });

  it("does not reuse a read that started before the announcement", async () => {
    const t = await tab(() => heard);
    const read = t.folders.settings.list();
    // Announced while the read is on its way: it may predate the change.
    heard = 1;
    await read;
    expect(await fetchesOf(() => t.folders.settings.list())).toEqual([1, 1]);
  });

  /** Answers to `GET /vault-docs` wait while `hold` is set, until `release`. */
  function holdDocs() {
    const answer = vi.mocked(globalThis.fetch).getMockImplementation();
    if (!answer) throw new Error("no fake server");
    const held: Array<() => void> = [];
    const release = () => {
      for (const go of held.splice(0)) go();
    };
    const control = { hold: false, held, release };
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (control.hold && url.endsWith("/vault-docs") && (init?.method ?? "GET") === "GET") {
        await new Promise<void>((go) => held.push(go));
      }
      return answer(input, init);
    });
    return control;
  }

  /** Answers to `GET /vault-docs` fail while `fail` is set. */
  function failDocs() {
    const answer = vi.mocked(globalThis.fetch).getMockImplementation();
    if (!answer) throw new Error("no fake server");
    const control = { fail: false };
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (control.fail && url.endsWith("/vault-docs") && (init?.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ code: "internal", message: "down" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return answer(input, init);
    });
    return control;
  }

  it("does not reuse a read that this tab's own write overtook", async () => {
    const t = await tab(() => heard);
    const docs = holdDocs();
    docs.hold = true;
    const read = t.folders.settings.list();
    for (let i = 0; i < 1000 && docs.held.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(docs.held).toHaveLength(1);
    // The write reads inside the lock, unheld, and lands before the read answers.
    docs.hold = false;
    await t.folders.dirs.create("work");
    docs.release();
    await read;
    expect(await fetchesOf(() => t.folders.dirs.list())).toEqual([1, 1]);
  });

  it("does not reuse a read that failed", async () => {
    const t = await tab(() => heard);
    const docs = failDocs();
    docs.fail = true;
    await expect(t.folders.settings.list()).rejects.toThrow();
    docs.fail = false;
    expect(await fetchesOf(() => t.folders.settings.list())).toEqual([1, 1]);
    expect(await fetchesOf(() => t.folders.settings.list())).toEqual([0, 0]);
  });

  it("fetches again after a lock and unlock", async () => {
    const t = await tab(() => heard);
    await openNote(t);
    t.lock();
    await t.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
    expect(await fetchesOf(() => t.folders.settings.list())).toEqual([1, 1]);
  });

  it("still retries the device record when it reuses the documents", async () => {
    const t = await tab(() => heard);
    await t.folders.settings.set("work", "shared");
    // Storage refuses the record: a sharing edit cannot keep its mark.
    refuseRecord = true;
    await t.folders.settings.set("work", "private").catch(() => undefined);
    await expect(t.bridges.sharingBlocked()).resolves.toBe("no_record");
    // Storage answers again. Nothing on the server changed, so nothing is fetched,
    // but the record is retried as a read would retry it, and sharing opens again.
    refuseRecord = false;
    expect(
      await fetchesOf(async () => {
        await expect(t.bridges.sharingBlocked()).resolves.toBeNull();
      }),
    ).toEqual([0, 0]);
  });
});
