/**
 * What happens to agent access when a note or folder moves or goes to the
 * trash: through the real transport, down to what the server is told.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "@/lib/api/client";
import type { FolderSetting, KdfParams } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import {
  adForVaultDoc,
  decryptEnvelope,
  deriveKek,
  sharedKeyFor,
  unwrapContentKey,
} from "@/lib/crypto";
import { decodeRules } from "@/lib/folders/vault-docs";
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

describe("agent access through moves and the trash", () => {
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

  const rulePaths = async () =>
    (await transport.folders.settings.list()).map((r) => `${r.folder_path}:${r.access}`).sort();

  /** The rules as sealed for bridges, under the current shared key. */
  async function bridgeRules(): Promise<ReadonlyArray<FolderSetting>> {
    const doc = server.docs.get("shared_rules");
    if (!doc) throw new Error("no shared rules");
    const door = server.wraps[0];
    if (!door) throw new Error("the account has no door");
    const kek = await deriveKek("correct horse battery staple", door.kdf_params);
    const key = await unwrapContentKey(door.wrapped_key, kek, "ACRN-TEST-0001");
    try {
      return decodeRules(
        decryptEnvelope(
          doc.payload,
          sharedKeyFor(key, server.sharedKeyVersion()),
          adForVaultDoc("shared_rules", doc.version),
        ),
      );
    } finally {
      key.fill(0);
    }
  }

  describe("the trash", () => {
    it("clears a note's level, so a new note at the path cannot pick it up", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "n" });
      await transport.folders.settings.set("n", "shared", "file");

      await transport.notes.delete(note.note_id);
      expect(await rulePaths()).toEqual([]);

      const fresh = await transport.notes.createNote({ body: "y", path: "n" });
      expect(server.notes.get(fresh.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("puts a note's level back when it is restored", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "n" });
      await transport.folders.settings.set("n", "shared", "file");
      await transport.notes.delete(note.note_id);

      await transport.notes.restore(note.note_id);

      expect(await rulePaths()).toEqual(["n:shared"]);
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
    });

    it("a level set at the path since then wins over the kept one", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "n" });
      await transport.folders.settings.set("n", "trusted", "file");
      await transport.notes.delete(note.note_id);
      await transport.folders.settings.set("n", "private", "file");

      await transport.notes.restore(note.note_id);

      expect(await rulePaths()).toEqual(["n:private"]);
      expect(server.notes.get(note.note_id)?.access).toBe("private");
    });

    it("a note restored under the next free name keeps its own level, not the path's", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "n" });
      await transport.folders.settings.set("n", "trusted", "file");
      await transport.notes.delete(note.note_id);
      const fresh = await transport.notes.createNote({ body: "y", path: "n" });
      await transport.folders.settings.set("n", "private", "file");

      const restored = await transport.notes.restore(note.note_id);

      expect(restored.path).toBe("n 2");
      expect(await rulePaths()).toEqual(["n 2:trusted", "n:private"]);
      expect(server.notes.get(fresh.note_id)?.access).toBe("private");
    });

    it("never opens a private note in a shared folder on its way out or back", async () => {
      await transport.folders.settings.set("open", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "open/n" });
      await transport.folders.settings.set("open/n", "private", "file");
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });

      await transport.notes.delete(note.note_id);
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });

      await transport.notes.restore(note.note_id);
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(await rulePaths()).toEqual(["open/n:private", "open:shared"]);
    });

    describe("a note private by its folder's rule, restored on its own", () => {
      const setup = async () => {
        await transport.folders.settings.set("top", "shared");
        const note = await transport.notes.createNote({ body: "x", path: "top/sec/n" });
        await transport.folders.settings.set("top/sec", "private");
        expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        await transport.folders.dirs.delete("top/sec");
        return note;
      };
      const stillPrivate = (id: string) =>
        expect(server.notes.get(id)).toMatchObject({ access: "private", seal_key: 0 });

      it("stays private", async () => {
        const note = await setup();
        await transport.notes.restore(note.note_id);
        stillPrivate(note.note_id);
      });

      it("stays private through a restore then a move to the top level", async () => {
        const note = await setup();
        await transport.notes.restore(note.note_id);
        stillPrivate(note.note_id);
        await transport.notes.updateMetadata(note.note_id, { path: "n" });
        stillPrivate(note.note_id);
      });

      it("stays private once the folder was deleted for good", async () => {
        const note = await setup();
        await transport.folders.dirs.purge("top/sec");
        await transport.notes.restore(note.note_id);
        stillPrivate(note.note_id);
      });

      it("stays private once a new folder took the path", async () => {
        const note = await setup();
        await transport.folders.dirs.create("top/sec");
        await transport.notes.restore(note.note_id);
        stillPrivate(note.note_id);
      });
    });

    it("restoring a subfolder alone brings back its own rule", async () => {
      await transport.folders.settings.set("top", "shared");
      await transport.folders.dirs.create("top/mid/sec");
      await transport.folders.settings.set("top/mid/sec", "private");
      const note = await transport.notes.createNote({ body: "x", path: "top/mid/sec/n" });
      await transport.folders.dirs.delete("top/mid");

      await transport.folders.dirs.restore("top/mid/sec");

      expect(await rulePaths()).toContain("top/mid/sec:private");
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("a note trashed before its folder never comes back more open", async () => {
      await transport.folders.settings.set("top", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "top/sec/n" });
      await transport.folders.settings.set("top/sec", "private");
      await transport.notes.delete(note.note_id);
      await transport.folders.dirs.delete("top/sec");
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });

      await transport.folders.dirs.restore("top/sec");

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("restoring a note does not open a new note at its path", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "n" });
      await transport.folders.settings.set("n", "shared", "file");
      await transport.notes.delete(a.note_id);
      const b = await transport.notes.createNote({ body: "b", path: "n" });

      await transport.notes.restore(a.note_id);

      expect(server.notes.get(b.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("two private notes at one path both stay private", async () => {
      await transport.folders.settings.set("open", "shared");
      const a = await transport.notes.createNote({ body: "a", path: "open/n" });
      const b = await transport.notes.createNote({ body: "b", path: "open/n" });
      await transport.folders.settings.set("open/n", "private", "file");
      await transport.notes.delete(a.note_id);
      await transport.notes.delete(b.note_id);

      await transport.notes.restore(a.note_id);

      expect(server.notes.get(a.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("restoring a folder does not open a note made there since", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "work/a" });
      await transport.folders.settings.set("work", "shared");
      await transport.folders.dirs.delete("work");
      const c = await transport.notes.createNote({ body: "c", path: "work/c" });

      await transport.folders.dirs.restore("work");

      expect(server.notes.get(c.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.notes.get(a.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
    });

    it("restoring a folder does not open a private note sharing a path with a trashed one", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "work/n" });
      await transport.folders.settings.set("work/n", "shared", "file");
      await transport.notes.delete(a.note_id);
      const b = await transport.notes.createNote({ body: "b", path: "elsewhere/n" });
      await transport.notes.updateMetadata(b.note_id, { path: "work/n" });
      await transport.folders.dirs.delete("work");

      await transport.folders.dirs.restore("work");

      expect(server.notes.get(b.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("a held-back level does not outlive the folder: holds are only ever private", async () => {
      await transport.folders.settings.set("work", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "work/a" });
      await transport.notes.delete(note.note_id);
      await transport.folders.settings.set("work", "trusted");

      await transport.notes.restore(note.note_id);
      await transport.folders.settings.set("work", null);

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(await rulePaths()).toEqual([]);
    });

    it("trashing a folder twice keeps the newer level", async () => {
      await transport.folders.dirs.create("work");
      await transport.folders.settings.set("work", "shared");
      await transport.folders.dirs.delete("work");
      await transport.notes.createNote({ body: "x", path: "work/n" });
      await transport.folders.settings.set("work", "trusted");
      await transport.folders.dirs.delete("work");

      await transport.folders.dirs.restore("work");

      expect(await rulePaths()).toEqual(["work:trusted"]);
    });

    it("leaves a bridge-filed note waiting for review when restored on its own", async () => {
      await transport.folders.settings.set("pub", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "pub/n" });
      const stored = server.notes.get(note.note_id);
      if (!stored) throw new Error("note not stored");
      stored.origin = { pairing_id: "pair_bridge" };
      stored.level_confirmed = false;
      await transport.folders.dirs.delete("pub");

      await transport.notes.restore(note.note_id);

      expect(server.notes.get(note.note_id)).toMatchObject({
        access: "private",
        level_confirmed: false,
      });
    });

    it("leaves a bridge-filed note waiting for review through the trash", async () => {
      await transport.folders.settings.set("pub", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "pub/n" });
      const stored = server.notes.get(note.note_id);
      if (!stored) throw new Error("note not stored");
      stored.origin = { pairing_id: "pair_bridge" };
      stored.level_confirmed = false;

      await transport.folders.dirs.delete("pub");
      await transport.folders.dirs.restore("pub");

      expect(server.notes.get(note.note_id)).toMatchObject({
        access: "shared",
        seal_key: 1,
        level_confirmed: false,
      });
    });

    it("clears a folder's levels and puts them all back on restore", async () => {
      const a = await transport.notes.createNote({ body: "a", path: "work/a" });
      const b = await transport.notes.createNote({ body: "b", path: "work/b" });
      await transport.folders.settings.set("work", "shared");
      await transport.folders.settings.set("work/b", "private", "file");

      await transport.folders.dirs.delete("work");
      expect(await rulePaths()).toEqual([]);

      const fresh = await transport.notes.createNote({ body: "c", path: "work/c" });
      expect(server.notes.get(fresh.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      await transport.notes.purge(fresh.note_id);

      await transport.folders.dirs.restore("work");
      expect(await rulePaths()).toEqual(["work/b:private", "work:shared"]);
      expect(server.notes.get(a.note_id)).toMatchObject({ access: "shared", seal_key: 1 });
      expect(server.notes.get(b.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    describe("a folder and a note of one name meeting on a restore", () => {
      const bridgePaths = async () => (await bridgeRules()).map((r) => r.folder_path).sort();

      it("a shared folder restored beside a private note of its name narrows to private", async () => {
        const inner = await transport.notes.createNote({ body: "a", path: "x/a" });
        await transport.folders.settings.set("x", "shared");
        await transport.folders.dirs.delete("x");
        const named = await transport.notes.createNote({ body: "n", path: "x" });

        const restored = await transport.folders.dirs.restore("x");

        expect(restored.narrowed).toEqual([{ path: "x", effect: "folder-now-private" }]);
        expect(server.notes.get(named.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(server.notes.get(inner.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(await transport.folders.settings.list()).toEqual([
          { folder_path: "x", access: "private", kind: "folder" },
        ]);
        expect(await bridgePaths()).toEqual([]);
      });

      it("a private note restored beside a shared folder of its name narrows the folder", async () => {
        const named = await transport.notes.createNote({ body: "n", path: "x" });
        await transport.notes.delete(named.note_id);
        const inner = await transport.notes.createNote({ body: "a", path: "x/a" });
        await transport.folders.settings.set("x", "shared");

        const restored = await transport.notes.restore(named.note_id);

        expect(restored.narrowed).toEqual([{ path: "x", effect: "folder-now-private" }]);
        expect(server.notes.get(named.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(server.notes.get(inner.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(await transport.folders.settings.list()).toEqual([
          { folder_path: "x", access: "private", kind: "folder" },
        ]);
        expect(await bridgePaths()).toEqual([]);
      });

      it("a private folder restored beside a shared note of its name keeps private, naming nothing inside", async () => {
        await transport.folders.settings.set("p", "shared");
        const inner = await transport.notes.createNote({ body: "a", path: "p/x/a" });
        await transport.folders.settings.set("p/x", "private");
        await transport.folders.dirs.delete("p/x");
        const named = await transport.notes.createNote({ body: "n", path: "p/x" });
        await transport.folders.settings.set("p/x", "shared", "file");

        const restored = await transport.folders.dirs.restore("p/x");

        expect(restored.narrowed).toEqual([{ path: "p/x", effect: "note-now-private" }]);
        expect(server.notes.get(named.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(server.notes.get(inner.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(await rulePaths()).toEqual(["p/x:private", "p:shared"]);
        expect(await bridgePaths()).toEqual(["p", "p/x"]);
      });

      it("a shared note restored beside a private folder of its name narrows, and says so", async () => {
        await transport.folders.settings.set("p", "shared");
        const named = await transport.notes.createNote({ body: "n", path: "p/x" });
        await transport.folders.settings.set("p/x", "shared", "file");
        await transport.notes.delete(named.note_id);
        const inner = await transport.notes.createNote({ body: "a", path: "p/x/a" });
        await transport.folders.settings.set("p/x", "private");

        const restored = await transport.notes.restore(named.note_id);

        expect(restored.narrowed).toEqual([{ path: "p/x", effect: "note-now-private" }]);
        expect(server.notes.get(named.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(server.notes.get(inner.note_id)).toMatchObject({ access: "private", seal_key: 0 });
        expect(await rulePaths()).toEqual(["p/x:private", "p:shared"]);
      });

      it("narrows nothing when both are private", async () => {
        const named = await transport.notes.createNote({ body: "n", path: "x" });
        await transport.notes.delete(named.note_id);
        await transport.notes.createNote({ body: "a", path: "x/a" });
        await transport.folders.settings.set("x", "private");

        const restored = await transport.notes.restore(named.note_id);

        expect(restored.narrowed ?? []).toEqual([]);
        expect(await rulePaths()).toEqual(["x:private"]);
      });

      it("a shared folder restored beside a trusted note of its name keeps shared, and the note narrows", async () => {
        await transport.folders.settings.set("p", "trusted");
        const inner = await transport.notes.createNote({ body: "a", path: "p/x/a" });
        await transport.folders.settings.set("p/x", "shared");
        await transport.folders.dirs.delete("p/x");
        const named = await transport.notes.createNote({ body: "n", path: "p/x" });
        await transport.folders.settings.set("p/x", "trusted", "file");

        const restored = await transport.folders.dirs.restore("p/x");

        expect(restored.narrowed).toEqual([{ path: "p/x", effect: "note-now-shared" }]);
        expect(server.notes.get(named.note_id)).toMatchObject({ access: "shared" });
        expect(server.notes.get(inner.note_id)).toMatchObject({ access: "shared" });
        expect(await transport.folders.settings.list()).toContainEqual({
          folder_path: "p/x",
          access: "shared",
          kind: "folder",
        });
        expect(await rulePaths()).toEqual(["p/x:shared", "p:trusted"]);
        expect(await bridgePaths()).toEqual(["p", "p/x"]);
      });

      for (const own of [false, true]) {
        it(`a trusted folder restored beside a live shared note of its name narrows to shared (own rule: ${own})`, async () => {
          await transport.folders.settings.set("p", "shared");
          const inner = await transport.notes.createNote({ body: "a", path: "p/x/a" });
          await transport.folders.settings.set("p/x", "trusted");
          await transport.folders.dirs.delete("p/x");
          const named = await transport.notes.createNote({ body: "n", path: "p/x" });
          if (own) await transport.folders.settings.set("p/x", "shared", "file");

          const restored = await transport.folders.dirs.restore("p/x");

          expect(restored.narrowed).toEqual([{ path: "p/x", effect: "folder-now-shared" }]);
          expect(server.notes.get(named.note_id)).toMatchObject({ access: "shared" });
          expect(server.notes.get(inner.note_id)).toMatchObject({ access: "shared" });
          expect(await rulePaths()).toEqual(["p/x:shared", "p:shared"]);
          expect(await bridgePaths()).toEqual(["p", "p/x"]);
        });
      }

      it("a shared note restored beside a trusted folder of its name narrows the folder", async () => {
        await transport.folders.settings.set("p", "shared");
        const named = await transport.notes.createNote({ body: "n", path: "p/x" });
        await transport.notes.delete(named.note_id);
        const inner = await transport.notes.createNote({ body: "a", path: "p/x/a" });
        await transport.folders.settings.set("p/x", "trusted");

        const restored = await transport.notes.restore(named.note_id);

        expect(restored.narrowed).toEqual([{ path: "p/x", effect: "folder-now-shared" }]);
        expect(server.notes.get(named.note_id)).toMatchObject({ access: "shared" });
        expect(server.notes.get(inner.note_id)).toMatchObject({ access: "shared" });
        expect(await rulePaths()).toEqual(["p/x:shared", "p:shared"]);
      });

      it("a live shared note made inside a trusted folder while it was trashed stays shared", async () => {
        await transport.folders.settings.set("p", "shared");
        const inner = await transport.notes.createNote({ body: "a", path: "p/x/a" });
        await transport.folders.settings.set("p/x", "trusted");
        await transport.folders.dirs.delete("p/x");
        const made = await transport.notes.createNote({ body: "new", path: "p/x/new" });
        expect(server.notes.get(made.note_id)).toMatchObject({ access: "shared" });

        const restored = await transport.folders.dirs.restore("p/x");

        expect(restored.narrowed ?? []).toEqual([]);
        expect(server.notes.get(inner.note_id)).toMatchObject({ access: "trusted" });
        expect(server.notes.get(made.note_id)).toMatchObject({ access: "shared" });
        expect(await rulePaths()).toEqual(["p/x/new:shared", "p/x:trusted", "p:shared"]);
      });

      it("narrows nothing when both are open at the same level", async () => {
        await transport.folders.settings.set("p", "trusted");
        await transport.folders.settings.set("p/x", "shared");
        await transport.folders.dirs.delete("p/x");
        const named = await transport.notes.createNote({ body: "n", path: "p/x" });
        await transport.folders.settings.set("p/x", "shared", "file");

        const restored = await transport.folders.dirs.restore("p/x");

        expect(restored.narrowed ?? []).toEqual([]);
        expect(server.notes.get(named.note_id)).toMatchObject({ access: "shared" });
        // The folder keeps its own shared level, not its trusted parent's.
        expect(await transport.folders.settings.list()).toContainEqual({
          folder_path: "p/x",
          access: "shared",
          kind: "folder",
        });
        expect(await rulePaths()).toEqual(["p/x:shared", "p:trusted"]);
      });
    });

    it("a folder made again at the path does not get the trashed one's level", async () => {
      await transport.folders.dirs.create("work");
      await transport.folders.settings.set("work", "shared");
      await transport.folders.dirs.delete("work");

      await transport.folders.dirs.create("work");

      expect(await rulePaths()).toEqual([]);
    });

    it("a permanent delete takes the kept level with it", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "n" });
      await transport.folders.settings.set("n", "shared", "file");
      await transport.notes.delete(note.note_id);

      await transport.notes.purge(note.note_id);

      const fresh = await transport.notes.createNote({ body: "y", path: "n" });
      expect(server.notes.get(fresh.note_id)?.access).toBe("private");
      expect(await rulePaths()).toEqual([]);
    });
  });

  describe("whatever the order", () => {
    // A small seeded generator, so a failure names a run that can be replayed.
    const generator = (seed: number) => {
      let state = seed;
      return (n: number) => {
        state = (state * 1664525 + 1013904223) % 2 ** 32;
        return Math.floor((state / 2 ** 32) * n);
      };
    };
    const NAMES = ["a", "b", "top", "open", "shut", "n"];

    const RUNS = Array.from({ length: 40 }, (_, i) => i + 1);
    it.each(RUNS)("once private, a note never opens (run %i)", async (seed) => {
      const pick = generator(seed);
      const name = () => NAMES[pick(NAMES.length)] as string;
      const path = () => (pick(3) === 0 ? name() : `${name()}/${name()}`);

      await transport.folders.settings.set("open", "shared");
      await transport.folders.settings.set("top", "trusted");
      await transport.folders.settings.set("top/shut", "private");
      await transport.folders.settings.set("n", "shared", "file");

      const ids: string[] = [];
      const wasPrivate = new Set<string>();
      for (let step = 0; step < 150; step++) {
        const list = await transport.notes.list({ include_deleted: true });
        const id = list[pick(Math.max(list.length, 1))]?.note_id;
        const live = list.filter((n) => n.deleted_at === null && n.path);
        const folder = live[pick(Math.max(live.length, 1))]?.path?.split("/")[0];
        const op = pick(7);
        const action = `${step}:${op}`;
        let detail = "";
        const before = await rulePaths();
        const paths = new Map(list.map((n) => [n.note_id, n.path]));
        try {
          if (op === 0 || !id)
            ids.push((await transport.notes.createNote({ body: "x", path: path() })).note_id);
          else if (op === 1) await transport.notes.updateMetadata(id, { path: path() });
          else if (op === 2) await transport.notes.delete(id);
          else if (op === 3) await transport.notes.restore(id);
          else if (op === 4 && folder) await transport.folders.dirs.delete(folder);
          else if (op === 5 && folder) await transport.folders.dirs.restore(folder);
          else if (op === 6 && folder) {
            const target = name();
            detail = `move ${folder} to ${target}`;
            await transport.folders.dirs.move(folder, target);
          }
        } catch {
          // Refusals are fine here: a move onto an occupied path, a restore of
          // something not in the trash. Refusing never opens anything.
        }
        for (const [noteId, stored] of server.notes) {
          if ((stored.seal_key ?? 0) === 0) wasPrivate.add(noteId);
          else if (wasPrivate.has(noteId)) {
            throw new Error(
              `run ${seed} step ${action} ${detail}: ${paths.get(noteId)} opened (${stored.access}); rules were ${before.join(", ")}; now ${(await rulePaths()).join(", ")}`,
            );
          }
        }
      }
      expect(wasPrivate.size).toBeGreaterThan(0);
      expect(ids.length).toBeGreaterThan(0);
    });

    // The folder rule on a note's own path decides the note when it is sealed,
    // so a move reads its level the same way.
    it("keeps a note at a private folder's own path private when it moves", async () => {
      await transport.folders.settings.set("open", "shared");
      await transport.folders.settings.set("top", "trusted");
      await transport.folders.settings.set("top/shut", "private");
      const note = await transport.notes.createNote({ body: "x", path: "top/shut" });
      expect(server.notes.get(note.note_id)?.access).toBe("private");

      await transport.notes.updateMetadata(note.note_id, { path: "open/moved" });

      expect(server.notes.get(note.note_id)?.access).toBe("private");
    });
  });

  describe("taking a note out of its folder", () => {
    it("keeps its name, sealed, with no path", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/my plan" });

      await transport.notes.updateMetadata(note.note_id, { path: null });

      const [listed] = await transport.notes.list();
      expect(listed).toMatchObject({ path: null, unfiled_name: "my plan" });
      expect(server.stored()).not.toContain("my plan");
    });

    it("drops the kept name once it has a path again", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/my plan" });
      await transport.notes.updateMetadata(note.note_id, { path: null });

      await transport.notes.updateMetadata(note.note_id, { path: "home/my plan" });

      const [listed] = await transport.notes.list();
      expect(listed?.path).toBe("home/my plan");
      expect(listed?.unfiled_name).toBeUndefined();
    });

    it("a shared note becomes private, and its rule goes", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "n" });
      await transport.folders.settings.set("n", "shared", "file");
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);

      await transport.notes.updateMetadata(note.note_id, { path: null });

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(await rulePaths()).toEqual([]);
    });

    it("filing Unfiled uses the names they kept", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "work/my plan" });
      await transport.notes.updateMetadata(note.note_id, { path: null });

      await transport.folders.dirs.fileUnfiled("Inbox");

      const [listed] = await transport.notes.list();
      expect(listed?.path).toBe("Inbox/my plan");
      expect(listed?.unfiled_name).toBeUndefined();
    });
  });

  describe("filing unfiled notes", () => {
    it("files them in one batch, and they stay private", async () => {
      await transport.folders.settings.set("Open", "shared");
      const a = await transport.notes.createNote({ body: "a" });
      const b = await transport.notes.createNote({ body: "b" });
      const before = server.calls.filter((c) => c.path === "/notes/batch").length;

      await transport.folders.dirs.fileUnfiled("Open");

      expect(server.calls.filter((c) => c.path === "/notes/batch").length - before).toBe(1);
      const paths = (await transport.notes.list()).map((n) => n.path);
      expect(paths.every((p) => p?.startsWith("Open/"))).toBe(true);
      for (const id of [a.note_id, b.note_id]) {
        expect(server.notes.get(id)).toMatchObject({ access: "private", seal_key: 0 });
      }
    });
  });

  describe("moves", () => {
    it("a private note moved into a shared folder is never readable by a bridge", async () => {
      await transport.folders.settings.set("open", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "diary/n" });

      await transport.notes.updateMetadata(note.note_id, { path: "open/n" });

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(await rulePaths()).toContain("open/n:private");
    });

    it("a private folder moved into a shared one keeps its notes private", async () => {
      await transport.folders.settings.set("open", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "diary/n" });

      await transport.folders.dirs.move("diary", "open/diary");

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("a folder moved beside its same-named shared note narrows the note to private", async () => {
      await transport.folders.settings.set("open", "shared");
      const named = await transport.notes.createNote({ body: "x", path: "x" });
      await transport.folders.settings.set("x", "shared", "file");
      const inner = await transport.notes.createNote({ body: "y", path: "x/a" });
      const deep = await transport.notes.createNote({ body: "z", path: "x/sub/b" });

      await transport.folders.dirs.move("x", "open/x");

      expect(server.notes.get(named.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.notes.get(inner.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.notes.get(deep.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(await transport.folders.settings.list()).toEqual(
        expect.arrayContaining([{ folder_path: "open/x", access: "private", kind: "folder" }]),
      );
      expect(await rulePaths()).toEqual(["open/x:private", "open:shared"]);
      // Bridges learn no name inside the folder.
      expect((await bridgeRules()).map((r) => r.folder_path).sort()).toEqual(["open", "open/x"]);
    });

    it("a folder moved beside its same-named private note stays private under one rule", async () => {
      await transport.folders.settings.set("open", "shared");
      const named = await transport.notes.createNote({ body: "x", path: "x" });
      await transport.folders.settings.set("x", "private", "file");
      const inner = await transport.notes.createNote({ body: "y", path: "x/a" });

      await transport.folders.dirs.move("x", "open/x");

      expect(server.notes.get(named.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.notes.get(inner.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(await transport.folders.settings.list()).toEqual(
        expect.arrayContaining([{ folder_path: "open/x", access: "private", kind: "folder" }]),
      );
      expect(await rulePaths()).toEqual(["open/x:private", "open:shared"]);
    });

    it("a shared note moved into a private folder is taken back from agents", async () => {
      const note = await transport.notes.createNote({ body: "x", path: "n" });
      await transport.folders.settings.set("n", "shared", "file");
      expect(server.notes.get(note.note_id)?.seal_key).toBe(1);

      await transport.notes.updateMetadata(note.note_id, { path: "diary/n" });

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(await rulePaths()).toEqual([]);
    });

    it("a note moved onto a private folder's path leaves that folder's rule alone", async () => {
      await transport.folders.settings.set("top", "shared");
      const inner = await transport.notes.createNote({ body: "x", path: "top/report/x" });
      await transport.folders.settings.set("top/report", "private");
      const note = await transport.notes.createNote({ body: "y", path: "report" });

      await transport.notes.updateMetadata(note.note_id, { path: "top/report" });

      expect(server.notes.get(inner.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(await rulePaths()).toContain("top/report:private");
    });

    it("refuses to hold a note private over an open folder's rule at the same path", async () => {
      await transport.folders.settings.set("work", "shared");
      const inner = await transport.notes.createNote({ body: "x", path: "work/x" });
      const note = await transport.notes.createNote({ body: "y", path: "a" });

      await expect(transport.notes.updateMetadata(note.note_id, { path: "work" })).rejects.toThrow(
        /already has a folder level/,
      );

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      expect(server.notes.get(inner.note_id)).toMatchObject({ access: "shared" });
      expect(await rulePaths()).toEqual(["work:shared"]);
    });

    it("a private note renamed onto a shared folder's path stays private", async () => {
      await transport.folders.settings.set("work", "shared", "file");
      const note = await transport.notes.createNote({ body: "x", path: "a" });

      await transport.notes.updateMetadata(note.note_id, { path: "work" });

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("a private note moved to a top-level path with an open rule stays private", async () => {
      await transport.folders.settings.set("todo", "shared", "file");
      await transport.folders.settings.set("priv", "private");
      const note = await transport.notes.createNote({ body: "x", path: "priv/todo" });

      await transport.notes.updateMetadata(note.note_id, { path: "todo" });

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("the Sidebar's restore then move to the top level never opens the note", async () => {
      await transport.folders.settings.set("top", "shared");
      await transport.folders.settings.set("todo", "shared", "file");
      const note = await transport.notes.createNote({ body: "x", path: "top/sec/todo" });
      await transport.folders.settings.set("top/sec", "private");
      await transport.folders.dirs.delete("top/sec");

      await transport.notes.restore(note.note_id);
      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
      await transport.notes.updateMetadata(note.note_id, { path: "todo" });

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("an unfiled note given a path in a shared folder stays private", async () => {
      await transport.folders.settings.set("open", "shared");
      const note = await transport.notes.createNote({ body: "x" });

      await transport.notes.updateMetadata(note.note_id, { path: "open/x" });

      expect(server.notes.get(note.note_id)).toMatchObject({ access: "private", seal_key: 0 });
    });

    it("a rule change and the move land in one batch", async () => {
      await transport.folders.settings.set("open", "shared");
      const note = await transport.notes.createNote({ body: "x", path: "diary/n" });
      const before = server.calls.filter((c) => c.path === "/notes/batch").length;

      await transport.notes.updateMetadata(note.note_id, { path: "open/n" });

      expect(server.calls.filter((c) => c.path === "/notes/batch").length - before).toBe(1);
    });
  });
});
