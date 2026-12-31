/**
 * What happens to agent access when a note or folder moves or goes to the
 * trash: through the real transport, down to what the server is told.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Access, KdfParams } from "@/lib/api/types";
import {
  adForNoteMeta,
  adForSnapshot,
  adForVaultDoc,
  decryptEnvelope,
  encryptEnvelope,
  sharedKeyFor,
} from "@/lib/crypto";
import type { SamePathEffect } from "@/lib/folders/plan";
import { decodeRules } from "@/lib/folders/vault-docs";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "./fake-server";
import {
  contentKey,
  intercept,
  TEST_KDF as KDF,
  unlockedHttpTransport as unlocked,
} from "./harness";

// Every test unlocks a new vault under the one test passphrase, and argon2id is
// most of what that costs. It answers the same for the same input, so the key
// an unlock derives (`web-key.ts`) is kept, and each unlock gets a copy of its
// own, since it zeroes it. Nothing else is kept: `contentKey` has the
// derivation through `@/lib/crypto`, loaded before this mock, so it runs the
// real one each time.
vi.mock("@/lib/crypto/kdf", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/crypto/kdf")>();
  const derived = new Map<string, Uint8Array>();
  return {
    ...real,
    async deriveKek(passphrase: string, params: KdfParams) {
      const input = JSON.stringify([passphrase, params]);
      const kek = derived.get(input) ?? (await real.deriveKek(passphrase, params));
      derived.set(input, kek.slice());
      return kek.slice();
    },
  };
});

/** What a row leaves behind: notes that must be private, and all of the rules. */
type Left = {
  readonly notes: ReadonlyArray<string>;
  readonly rules: ReadonlyArray<string>;
};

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

  /** A new note's id. */
  const make = async (path?: string) =>
    (await transport.notes.createNote({ body: "x", ...(path ? { path } : {}) })).note_id;
  const setFolder = (path: string, level: Access | null) =>
    transport.folders.settings.set(path, level);
  const setNote = (path: string, level: Access) =>
    transport.folders.settings.set(path, level, "file");
  const move = (id: string, path: string | null) => transport.notes.updateMetadata(id, { path });
  const dirs = () => transport.folders.dirs;

  /** The note is at `level`, under the key that level is sealed with. */
  const expectLevel = (id: string, level: Access) =>
    expect(server.notes.get(id)).toMatchObject({
      access: level,
      seal_key: level === "private" ? 0 : 1,
    });

  const rulePaths = async () =>
    (await transport.folders.settings.list()).map((r) => `${r.folder_path}:${r.access}`).sort();

  const expectLeft = async ({ notes, rules }: Left) => {
    for (const id of notes) expectLevel(id, "private");
    expect(await rulePaths()).toEqual(rules);
  };

  /** How many batches `act` sends. */
  async function batchesSent(act: () => Promise<unknown>): Promise<number> {
    const sent = () => server.calls.filter((c) => c.path === "/notes/batch").length;
    const before = sent();
    await act();
    return sent() - before;
  }

  /** The paths bridges are told of: the rules sealed for them, opened under the
   *  current shared key. */
  async function bridgePaths(): Promise<ReadonlyArray<string>> {
    const doc = server.docs.get("shared_rules");
    if (!doc) throw new Error("no shared rules");
    const key = await contentKey(server);
    try {
      const rules = decodeRules(
        decryptEnvelope(
          doc.payload,
          sharedKeyFor(key, server.sharedKeyVersion()),
          adForVaultDoc("shared_rules", doc.version),
        ),
      );
      return rules.map((r) => r.folder_path).sort();
    } finally {
      key.fill(0);
    }
  }

  describe("a level set on something now in the trash covers nothing made in its place", () => {
    const trashedSharedNote = async () => {
      const id = await make("n");
      await setNote("n", "shared");
      await transport.notes.delete(id);
      return id;
    };

    it.each<[string, string, () => Promise<unknown>]>([
      ["a note in the trash", "n", trashedSharedNote],
      [
        "a note deleted for good",
        "n",
        async () => transport.notes.purge(await trashedSharedNote()),
      ],
      [
        "a folder made again where one is in the trash",
        "work/n",
        async () => {
          await dirs().create("work");
          await setFolder("work", "shared");
          await dirs().delete("work");
          await dirs().create("work");
        },
      ],
    ])("%s", async (_, path, arrange) => {
      await arrange();
      expect(await rulePaths()).toEqual([]);
      await expectLeft({ notes: [await make(path)], rules: [] });
    });
  });

  describe("a restore puts back", () => {
    it("a note's own level", async () => {
      const id = await make("n");
      await setNote("n", "shared");
      await transport.notes.delete(id);

      await transport.notes.restore(id);

      expect(await rulePaths()).toEqual(["n:shared"]);
      expectLevel(id, "shared");
    });

    it("no level over one set at the path since", async () => {
      const id = await make("n");
      await setNote("n", "trusted");
      await transport.notes.delete(id);
      await setNote("n", "private");

      await transport.notes.restore(id);

      await expectLeft({ notes: [id], rules: ["n:private"] });
    });

    it("a note's own level under the next free name, leaving the path's alone", async () => {
      const id = await make("n");
      await setNote("n", "trusted");
      await transport.notes.delete(id);
      const fresh = await make("n");
      await setNote("n", "private");

      expect((await transport.notes.restore(id)).path).toBe("n 2");

      await expectLeft({ notes: [fresh], rules: ["n 2:trusted", "n:private"] });
      expectLevel(id, "trusted");
    });

    it("every level at and under a folder, which covered nothing made there meanwhile", async () => {
      const a = await make("work/a");
      const b = await make("work/b");
      await setFolder("work", "shared");
      await setNote("work/b", "private");

      await dirs().delete("work");
      expect(await rulePaths()).toEqual([]);
      const fresh = await make("work/c");
      expectLevel(fresh, "private");
      await transport.notes.purge(fresh);

      await dirs().restore("work");
      await expectLeft({ notes: [b], rules: ["work/b:private", "work:shared"] });
      expectLevel(a, "shared");
    });

    it("the newer level of a folder that went to the trash twice", async () => {
      await dirs().create("work");
      await setFolder("work", "shared");
      await dirs().delete("work");
      await make("work/n");
      await setFolder("work", "trusted");
      await dirs().delete("work");

      await dirs().restore("work");

      expect(await rulePaths()).toEqual(["work:trusted"]);
    });

    it("no level to a note that had only its folder's, so it closes with the folder", async () => {
      await setFolder("work", "shared");
      const id = await make("work/a");
      await transport.notes.delete(id);
      await setFolder("work", "trusted");

      await transport.notes.restore(id);
      await setFolder("work", null);

      await expectLeft({ notes: [id], rules: [] });
    });

    it.each<[string, Access, (id: string) => Promise<unknown>]>([
      ["the note alone", "private", (id) => transport.notes.restore(id)],
      ["its folder", "shared", () => dirs().restore("pub")],
    ])("a bridge-filed note still waiting for review, restoring %s", async (_, level, restore) => {
      await setFolder("pub", "shared");
      const id = await make("pub/n");
      server.markBridgeCreated(id);
      expect(server.notes.get(id)).toMatchObject({ level_confirmed: false });
      await dirs().delete("pub");

      await restore(id);

      expectLevel(id, level);
      expect(server.notes.get(id)).toMatchObject({ level_confirmed: false });
    });
  });

  describe("a private note restored on its own from a private folder stays private", () => {
    type Restored = {
      /** Done before the note is made. */
      readonly before?: () => Promise<unknown>;
      /** Done while its folder is in the trash. */
      readonly meanwhile?: () => Promise<unknown>;
      /** Where the note goes once it is back, under its own name. */
      readonly to?: string;
    };

    it.each<[string, Restored]>([
      // A folder deleted for good takes its trashed notes, unless the note was
      // not among those the person was told would go: as here.
      [
        "once the folder was deleted for good",
        { meanwhile: () => dirs().purge("top/sec", { notes: [] }) },
      ],
      ["once a new folder took the path", { meanwhile: () => dirs().create("top/sec") }],
      ["then moved to the top level", { to: "n" }],
      [
        "then moved to a top-level path with an open rule",
        { before: () => setNote("todo", "shared"), to: "todo" },
      ],
    ])("%s", async (_, { before, meanwhile, to }) => {
      await setFolder("top", "shared");
      await before?.();
      const id = await make(`top/sec/${to ?? "n"}`);
      await setFolder("top/sec", "private");
      expectLevel(id, "private");
      await dirs().delete("top/sec");
      await meanwhile?.();

      await transport.notes.restore(id);

      expectLevel(id, "private");
      if (to) await move(id, to);
      expectLevel(id, "private");
    });
  });

  describe("a private note is never opened by the trash", () => {
    it.each<[string, () => Promise<Left>]>([
      [
        "on its way out of a shared folder or back",
        async () => {
          await setFolder("open", "shared");
          const id = await make("open/n");
          await setNote("open/n", "private");
          expectLevel(id, "private");
          await transport.notes.delete(id);
          expectLevel(id, "private");
          await transport.notes.restore(id);
          return { notes: [id], rules: ["open/n:private", "open:shared"] };
        },
      ],
      [
        "restoring its private subfolder alone",
        async () => {
          await setFolder("top", "shared");
          await dirs().create("top/mid/sec");
          await setFolder("top/mid/sec", "private");
          const id = await make("top/mid/sec/n");
          await dirs().delete("top/mid");
          await dirs().restore("top/mid/sec");
          return { notes: [id], rules: ["top/mid/sec:private", "top:shared"] };
        },
      ],
      [
        "when it went to the trash before its folder",
        async () => {
          await setFolder("top", "shared");
          const id = await make("top/sec/n");
          await setFolder("top/sec", "private");
          await transport.notes.delete(id);
          await dirs().delete("top/sec");
          expectLevel(id, "private");
          await dirs().restore("top/sec");
          return { notes: [id], rules: ["top/sec:private", "top:shared"] };
        },
      ],
      [
        "when another private note at its path is in the trash too",
        async () => {
          await setFolder("open", "shared");
          const a = await make("open/n");
          const b = await make("open/n");
          await setNote("open/n", "private");
          await transport.notes.delete(a);
          await transport.notes.delete(b);
          await transport.notes.restore(a);
          return { notes: [a], rules: ["open/n:private", "open:shared"] };
        },
      ],
      [
        "restoring a shared note whose path it took",
        async () => {
          const a = await make("n");
          await setNote("n", "shared");
          await transport.notes.delete(a);
          const b = await make("n");
          await transport.notes.restore(a);
          return { notes: [b], rules: ["n 2:shared"] };
        },
      ],
      [
        "restoring a shared folder it was made in since",
        async () => {
          const a = await make("work/a");
          await setFolder("work", "shared");
          await dirs().delete("work");
          const c = await make("work/c");
          await dirs().restore("work");
          expectLevel(a, "shared");
          return { notes: [c], rules: ["work/c:private", "work:shared"] };
        },
      ],
      [
        "restoring a folder with a shared note trashed at its path",
        async () => {
          const a = await make("work/n");
          await setNote("work/n", "shared");
          await transport.notes.delete(a);
          const b = await make("elsewhere/n");
          await move(b, "work/n");
          await dirs().delete("work");
          await dirs().restore("work");
          return { notes: [b], rules: [] };
        },
      ],
    ])("%s", async (_, run) => {
      await expectLeft(await run());
    });
  });

  describe("a folder and a note of one name meeting on a restore", () => {
    type Meeting = {
      /** The level of the folder around both. None: both are at the top level. */
      readonly parent?: Access;
      readonly folder: Access;
      /** The folder is only a rule: nothing was made in it. */
      readonly empty?: true;
      /** The note's own rule. None: the note has its parent's level. */
      readonly note?: Access;
      /** Which of the two comes back, beside the other. */
      readonly back: "folder" | "note";
      /** The level both end at. */
      readonly ends: Access;
      /** What gave way, when the two were at different levels. */
      readonly narrowed?: SamePathEffect;
    };

    // Columns line up so the rows read as a table.
    // biome-ignore format: one row per meeting
    it.each<[string, Meeting]>([
      ["a shared folder back beside a private note",            { back: "folder", folder: "shared",  ends: "private", narrowed: "folder-now-private" }],
      ["a private note back beside a shared folder",            { back: "note",   folder: "shared",  ends: "private", narrowed: "folder-now-private" }],
      ["a private folder back beside a shared note",            { back: "folder", parent: "shared",  folder: "private", note: "shared",  ends: "private", narrowed: "note-now-private" }],
      ["a shared note back beside a private folder",            { back: "note",   parent: "shared",  folder: "private", note: "shared",  ends: "private", narrowed: "note-now-private" }],
      ["a private note back beside a private folder",           { back: "note",   folder: "private", ends: "private" }],
      ["a shared folder back beside a trusted note",            { back: "folder", parent: "trusted", folder: "shared",  note: "trusted", ends: "shared", narrowed: "note-now-shared" }],
      ["a trusted folder back beside a note its parent shares", { back: "folder", parent: "shared",  folder: "trusted", ends: "shared", narrowed: "folder-now-shared" }],
      ["a trusted folder back beside a note shared by itself",  { back: "folder", parent: "shared",  folder: "trusted", note: "shared",  ends: "shared", narrowed: "folder-now-shared" }],
      ["a note its parent shares back beside a trusted folder", { back: "note",   parent: "shared",  folder: "trusted", ends: "shared", narrowed: "folder-now-shared" }],
      ["a shared folder back beside a shared note, both in a trusted one", { back: "folder", parent: "trusted", folder: "shared", empty: true, note: "shared", ends: "shared" }],
    ])("end at the stricter level: %s", async (_, meeting) => {
      const { parent, folder, empty, note, back, ends, narrowed } = meeting;
      const path = parent ? "p/x" : "x";
      const makeFolder = async () => {
        const inner = empty ? null : await make(`${path}/a`);
        await setFolder(path, folder);
        return inner;
      };
      const makeNote = async () => {
        const named = await make(path);
        if (note) await setNote(path, note);
        return named;
      };
      const meet = async () => {
        if (back === "folder") {
          const inner = await makeFolder();
          await dirs().delete(path);
          const named = await makeNote();
          return { inner, named, restored: await dirs().restore(path) };
        }
        const named = await makeNote();
        await transport.notes.delete(named);
        const inner = await makeFolder();
        return { inner, named, restored: await transport.notes.restore(named) };
      };
      if (parent) await setFolder("p", parent);

      const { inner, named, restored } = await meet();

      expect(restored.narrowed ?? []).toEqual(narrowed ? [{ path, effect: narrowed }] : []);
      expectLevel(named, ends);
      if (inner) expectLevel(inner, ends);
      expect(await transport.folders.settings.list()).toEqual([
        ...(parent ? [{ folder_path: "p", access: parent, kind: "folder" }] : []),
        { folder_path: path, access: ends, kind: "folder" },
      ]);
      // Bridges learn no name inside the folder, nor a private one on its own.
      expect(await bridgePaths()).toEqual(parent ? ["p", path] : []);
    });

    it("leave a shared note made inside a trusted folder, while it was trashed, shared", async () => {
      await setFolder("p", "shared");
      const inner = await make("p/x/a");
      await setFolder("p/x", "trusted");
      await dirs().delete("p/x");
      const made = await make("p/x/new");
      expectLevel(made, "shared");

      const restored = await dirs().restore("p/x");

      expect(restored.narrowed ?? []).toEqual([]);
      expectLevel(inner, "trusted");
      expectLevel(made, "shared");
      expect(await rulePaths()).toEqual(["p/x/new:shared", "p/x:trusted", "p:shared"]);
    });
  });

  describe("a private note is never opened by a move", () => {
    it.each<[string, () => Promise<Left>]>([
      [
        "into a shared folder, its rule and its path in one batch",
        async () => {
          await setFolder("open", "shared");
          const id = await make("diary/n");
          expect(await batchesSent(() => move(id, "open/n"))).toBe(1);
          return { notes: [id], rules: ["open/n:private", "open:shared"] };
        },
      ],
      [
        "with its folder into a shared one",
        async () => {
          await setFolder("open", "shared");
          const id = await make("diary/n");
          await dirs().move("diary", "open/diary");
          return { notes: [id], rules: ["open/diary:private", "open:shared"] };
        },
      ],
      [
        "from no path into a shared folder",
        async () => {
          await setFolder("open", "shared");
          const id = await make();
          await move(id, "open/x");
          return { notes: [id], rules: ["open/x:private", "open:shared"] };
        },
      ],
      [
        "filed with every note that has no path into a shared folder, in one batch",
        async () => {
          await setFolder("Open", "shared");
          const ids = [await make(), await make()];
          expect(await batchesSent(() => dirs().fileUnfiled("Open"))).toBe(1);
          const paths = (await transport.notes.list()).map((n) => n.path);
          expect(paths.every((p) => p?.startsWith("Open/"))).toBe(true);
          return {
            notes: ids,
            rules: ["Open:shared", ...paths.map((p) => `${p}:private`)].sort(),
          };
        },
      ],
      [
        "by a rename onto a path with an open rule",
        async () => {
          await setNote("work", "shared");
          const id = await make("a");
          await move(id, "work");
          return { notes: [id], rules: ["work:private"] };
        },
      ],
      [
        "out of a private folder to a top-level path with an open rule",
        async () => {
          await setNote("todo", "shared");
          await setFolder("priv", "private");
          const id = await make("priv/todo");
          await move(id, "todo");
          return { notes: [id], rules: ["priv:private", "todo:private"] };
        },
      ],
      [
        // The folder rule on a note's own path decides the note when it is
        // sealed, so a move reads its level the same way.
        "away from a private folder's own path",
        async () => {
          await setFolder("open", "shared");
          await setFolder("top", "trusted");
          await setFolder("top/shut", "private");
          const id = await make("top/shut");
          expectLevel(id, "private");
          await move(id, "open/moved");
          return {
            notes: [id],
            rules: ["open/moved:private", "open:shared", "top/shut:private", "top:trusted"],
          };
        },
      ],
      [
        "onto a private folder's path, whose rule stays",
        async () => {
          await setFolder("top", "shared");
          const inner = await make("top/report/x");
          await setFolder("top/report", "private");
          const id = await make("report");
          await move(id, "top/report");
          return { notes: [inner, id], rules: ["top/report:private", "top:shared"] };
        },
      ],
    ])("%s", async (_, run) => {
      await expectLeft(await run());
    });

    it("onto an open folder's path, which is refused", async () => {
      await setFolder("work", "shared");
      const inner = await make("work/x");
      const id = await make("a");

      await expect(move(id, "work")).rejects.toThrow(/already has a folder level/);

      await expectLeft({ notes: [id], rules: ["work:shared"] });
      expectLevel(inner, "shared");
    });

    it.each([
      "shared",
      "private",
    ] as const)("with its folder beside the folder's same-named %s note, under one private rule", async (level) => {
      await setFolder("open", "shared");
      const named = await make("x");
      await setNote("x", level);
      const inner = await make("x/a");
      const deep = await make("x/sub/b");

      await dirs().move("x", "open/x");

      await expectLeft({
        notes: [named, inner, deep],
        rules: ["open/x:private", "open:shared"],
      });
      expect(await transport.folders.settings.list()).toContainEqual({
        folder_path: "open/x",
        access: "private",
        kind: "folder",
      });
      // Bridges learn no name inside the folder.
      expect(await bridgePaths()).toEqual(["open", "open/x"]);
    });
  });

  describe("a copy is never more open than its original, from its first write on", () => {
    const COPY = "work/copy";
    /** Each level a write gave a note other than `id`, in order. */
    async function copied(id: string, path = COPY): Promise<ReadonlyArray<string>> {
      const levels: string[] = [];
      const undo = intercept((method, _path, body) => {
        JSON.stringify(method === "GET" ? null : (body ?? null), (_, v) => {
          if (v?.note_id && v.note_id !== id && v.access) levels.push(`${v.access}:${v.seal_key}`);
          return v;
        });
        return null;
      });
      const made = await transport.notes.createNote({ body: "x", path, copyOf: id });
      undo();
      expect(made.path).toBe(path);
      expect((await transport.notes.readBody(made.note_id))?.body).toBe("x");
      return levels;
    }

    it.each<[string, () => Promise<string>, ReadonlyArray<string>, ReadonlyArray<string>]>([
      [
        "private by its own rule",
        async () => {
          const id = await make("work/n");
          await setNote("work/n", "private");
          return id;
        },
        ["private:0"],
        ["work/copy:private", "work/n:private", "work:trusted"],
      ],
      [
        "private by its folder",
        async () => {
          await setFolder("work/shut", "private");
          return make("work/shut/n");
        },
        ["private:0"],
        ["work/copy:private", "work/shut:private", "work:trusted"],
      ],
      ["with no folder", () => make(), ["private:0"], ["work/copy:private", "work:trusted"]],
      [
        "shared",
        async () => {
          const id = await make("work/n");
          await setNote("work/n", "shared");
          return id;
        },
        ["private:0", "shared:1"],
        ["work/copy:shared", "work/n:shared", "work:trusted"],
      ],
      ["trusted", () => make("work/n"), ["trusted:1"], ["work:trusted"]],
    ])("in a trusted folder, of a note %s", async (_, original, levels, rules) => {
      await setFolder("work", "trusted");
      const id = await original();
      expect(await copied(id)).toEqual(levels);
      expect(await rulePaths()).toEqual(rules);
    });

    it.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
      [
        "its folder is private, then trusted again",
        () => setFolder("work", "private"),
        () => setFolder("work", "trusted"),
      ],
      [
        "its folder has no level, then is shared",
        () => setFolder("work", null),
        () => setFolder("work", "shared"),
      ],
    ])("keeps a private level of the original's own, made while %s", async (_, shut, open) => {
      await setFolder("work", "trusted");
      const id = await make("work/n");
      await setNote("work/n", "private");
      await make("work/a/shut/n");
      await setFolder("work/a/shut", "private");
      await shut();
      const copy = await transport.notes.createNote({ body: "x", path: COPY, copyOf: id });
      await dirs().create("work/a copy", { copyOf: "work/a" });
      await open();
      expectLevel(copy.note_id, "private");
      expectLevel(await make("work/a copy/shut/n"), "private");
    });

    it("takes the person's own choice of private along, into a private folder too", async () => {
      const id = await make("diary/n");
      await setNote("diary/n", "private");
      await transport.notes.createNote({ body: "x", path: "diary/copy", copyOf: id });
      await setFolder("diary", "shared");
      await move(id, null);
      const loose = await transport.notes.createNote({ body: "x", copyOf: id });
      await setFolder("open", "shared");
      await move(loose.note_id, "open/copy");
      await setFolder("open", "trusted");
      for (const noteId of server.notes.keys()) expectLevel(noteId, "private");
    });

    it("whose place is refused goes, so nothing is left of it", async () => {
      await setFolder("work", "trusted");
      const id = await make("diary/n");
      await make(COPY);
      await expect(copied(id)).rejects.toThrow(/already there/);
      expect(server.notes.size).toBe(2);
    });

    it("of a folder, with the levels in it that are narrower where the copy goes", async () => {
      await setFolder("top", "trusted");
      await setFolder("top/a", "shared");
      await setFolder("top/a/shut", "private");
      await setFolder("top/a/shut/open", "trusted");
      await setFolder("top/a/empty", "private");
      await make("top/a/shut/open/n");
      const before = await rulePaths();
      await dirs().create("top/a copy", { copyOf: "top/a" });
      const added = (await rulePaths()).filter((r) => !before.includes(r));
      expect(added).toEqual(["top/a copy/shut:private", "top/a copy:shared"]);
    });
  });

  describe("a private note in a trusted folder is sent under no shared key by two devices", () => {
    let other: Transport;
    let id: string;
    let opened: string[];
    const update = (t: Transport, patch: Parameters<Transport["notes"]["updateMetadata"]>[1]) =>
      t.notes.updateMetadata(id, patch);

    beforeEach(async () => {
      await setFolder("work", "trusted");
      await setFolder("open", "shared");
      id = await make("diary/n");
      await move(id, "work/n");
      other = await unlocked();
      await other.notes.list();
      opened = [];
      const key = sharedKeyFor(await contentKey(server), 1);
      intercept((_method, path, body) => {
        JSON.stringify(body ?? null, (_, v) => {
          const { snapshot_id, payload } = (v?.note_id === id && v.snapshot) || {};
          if (payload) {
            try {
              decryptEnvelope(payload, key, adForSnapshot(id, snapshot_id));
              opened.push(path);
            } catch {
              // Not under the shared key.
            }
          }
          return v;
        });
        return null;
      });
    });
    afterEach(() => other.lock());

    const first: Record<string, () => Promise<unknown>> = {
      "unfiles it": () => update(transport, { path: null }),
      "renames it": () => update(transport, { path: "work/z" }),
      "trashes it": () => transport.notes.delete(id),
      "moves it to a private folder": () => update(transport, { path: "diary/n" }),
      "moves its folder": () => dirs().move("work", "done"),
    };
    const second: Record<string, () => Promise<unknown>> = {
      "renames it": () => update(other, { path: "work/w" }),
      "moves it to a shared folder": () => update(other, { path: "open/w" }),
      "changes its properties": () => update(other, { frontmatter: { a: "b" } }),
      "shares its folder": () => other.folders.settings.set("work", "shared"),
      "moves its folder": () => other.folders.dirs.move("work", "elsewhere"),
      "trashes it": () => other.notes.delete(id),
    };
    it.each(
      Object.keys(first).flatMap((a) => Object.keys(second).map((b) => [a, b] as const)),
    )("one %s, then the other, which has not heard, %s", async (a, b) => {
      await first[a]?.();
      // It may be told to look again: what it sends is what counts.
      await second[b]?.().catch(() => undefined);
      await other.notes.list();
      expect(opened).toEqual([]);
      expectLevel(id, "private");
    });

    /** `other` reads the documents once per rename, each time as that rename left
     *  them, and then as they are. */
    async function docsBehind(renames: number): Promise<void> {
      const past: string[] = [];
      let keep = true;
      intercept(async (method, path, _body, send) => {
        if (method !== "GET" || path !== "/vault-docs") return null;
        const now = await send();
        if (keep) past.push(await now.clone().text());
        const old = keep ? undefined : past.shift();
        return old === undefined ? now : new Response(old, now);
      });
      for (let n = 0; n < renames; n++) {
        await update(transport, { path: `work/z${n}` });
      }
      keep = false;
    }

    it.each<[string, () => Promise<unknown>]>([
      ["shares its folder", () => other.folders.settings.set("work", "shared")],
      ["moves its folder", () => other.folders.dirs.move("work", "elsewhere")],
    ])("one renames it, then the other %s", async (_, act) => {
      await docsBehind(1);
      await act();
      expect(opened).toEqual([]);
      expectLevel(id, "private");
    });

    it("a change that shares notes lands while this page keeps listing them", async () => {
      const shared = await make("diary/other");
      let busy = false;
      let lists = 0;
      intercept(async (method, path) => {
        if (method !== "GET" || path !== "/vault-docs" || busy) return null;
        busy = true;
        await transport.notes.list();
        lists++;
        busy = false;
        return null;
      });
      await setFolder("diary", "shared");
      expect(lists).toBeGreaterThan(1);
      expectLevel(shared, "shared");
      expectLevel(id, "private");
    });

    it("a change that shares notes is refused while the rules keep changing under it", async () => {
      const shared = await make("work/other");
      await docsBehind(12);
      const before = structuredClone(server.notes.get(shared));
      await expect(other.folders.settings.set("work", "shared")).rejects.toThrow(
        /changed on another device meanwhile/,
      );
      expect(server.notes.get(shared)).toEqual(before);
      expect(opened).toEqual([]);
      expectLevel(id, "private");
    });
  });

  describe("a note the person made private is opened by its own setting and nothing else", () => {
    let id: string;
    /** Serve rules that lack the note's own. */
    let rulesWithoutIt: () => void;
    let other: Transport | null;

    const metaOf = async () => {
      const row = server.notes.get(id);
      const under = row?.seal_key
        ? sharedKeyFor(await contentKey(server), row.seal_key)
        : await contentKey(server);
      return JSON.parse(
        new TextDecoder().decode(decryptEnvelope(row?.meta as string, under, adForNoteMeta(id))),
      );
    };
    const isMarked = async () => (await metaOf()).structure !== null;
    /** Leave the note its rule and no mark. */
    async function unmark() {
      const row = server.notes.get(id);
      if (!row) throw new Error("no such note");
      const plain = JSON.stringify({ ...(await metaOf()), structure: null });
      row.meta = encryptEnvelope(plain, await contentKey(server), adForNoteMeta(id));
      row.meta_version++;
    }
    const secondDevice = async () => {
      other = await unlocked();
      await other.notes.list();
      return other;
    };

    beforeEach(async () => {
      other = null;
      await setFolder("work", "trusted");
      id = await make("work/n");
      const docs = structuredClone([...server.docs]);
      rulesWithoutIt = () => {
        server.docs.clear();
        for (const [name, doc] of docs) server.docs.set(name, doc);
      };
      await setNote("work/n", "private");
    });
    afterEach(() => other?.lock());

    const LACKING = "rules that lack its own";
    const GIVEN = ["rules that hold its own", LACKING];
    const acts: Record<string, (t: Transport) => Promise<unknown>> = {
      "shares its folder": (t) => t.folders.settings.set("work", "shared"),
      "makes its folder private, then trusted": async (t) => {
        await t.folders.settings.set("work", "private");
        await t.folders.settings.set("work", "trusted");
      },
      "moves its folder, then shares it": async (t) => {
        await t.folders.dirs.move("work", "done");
        await t.folders.settings.set("done", "shared");
      },
      "renames it, then shares its folder": async (t) => {
        await t.notes.updateMetadata(id, { path: "work/z" });
        await t.folders.settings.set("work", "shared");
      },
      "unfiles and files it, then shares its folder": async (t) => {
        await t.notes.updateMetadata(id, { path: null });
        await t.notes.updateMetadata(id, { path: "work/z" });
        await t.folders.settings.set("work", "shared");
      },
      "trashes and restores it, then shares its folder": async (t) => {
        await t.notes.delete(id);
        await t.notes.restore(id);
        await t.folders.settings.set("work", "shared");
      },
    };
    it.each(
      GIVEN.flatMap((given) => Object.keys(acts).map((act) => [given, act] as const)),
    )("given %s, a device that %s keeps it private, until its own level is set", async (given, act) => {
      if (given === LACKING) rulesWithoutIt();
      const t = await secondDevice();
      await acts[act]?.(t);

      expectLevel(id, "private");
      expect(await isMarked()).toBe(true);
      const path = (await t.notes.list()).find((n) => n.note_id === id)?.path as string;
      expect(await t.folders.settings.list()).toContainEqual({
        folder_path: path,
        access: "private",
        kind: "file",
      });

      await t.folders.settings.set(path, "shared", "file");
      expectLevel(id, "shared");
      expect(await isMarked()).toBe(false);
    });

    it.each(
      GIVEN,
    )("given %s, its own level taken off lets it follow its folder again", async (given) => {
      if (given === LACKING) rulesWithoutIt();
      const t = await secondDevice();
      await t.folders.settings.set("work/n", null, "file");
      expectLevel(id, "trusted");
      expect(await isMarked()).toBe(false);
    });

    it.each([
      ["2099-01-01T00:00:00Z"],
      ["2000-01-01T00:00:00Z"],
      ["no date"],
    ])("a mark under a shared key says nothing, nor does its date (%s): only the person's own key speaks for them", async (at) => {
      await setNote("work/n", "shared");
      const row = server.notes.get(id);
      if (!row) throw new Error("no such note");
      const edited = { at, head: row.snapshot.snapshot_id };
      const plain = JSON.stringify({ ...(await metaOf()), structure: {}, edited });
      const shared = sharedKeyFor(await contentKey(server), row.seal_key as number);
      row.meta = encryptEnvelope(plain, shared, adForNoteMeta(id));
      row.meta_version++;
      const t = await secondDevice();
      const listed = (await t.notes.list()).find((n) => n.note_id === id);
      expect(listed?.updated_at).toBe(row.updated_at);
      await t.folders.settings.set("work/n", null, "file");
      await t.folders.settings.set("work", "private");
      await t.folders.settings.set("work", "shared");
      expectLevel(id, "shared");
    });

    describe("one with a private rule of its own and no mark", () => {
      const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

      it("is marked by the next list, once, and keeps its date and its place", async () => {
        const later = await make("work/later");
        await unmark();
        const t = await secondDevice();
        const before = await t.notes.list();
        await vi.waitFor(async () => expect(await isMarked()).toBe(true));
        await settled();
        expect(
          await batchesSent(async () => {
            const after = await t.notes.list();
            expect(after.map((n) => [n.note_id, n.updated_at])).toEqual(
              before.map((n) => [n.note_id, n.updated_at]),
            );
            expect(after.map((n) => n.note_id)).toContain(later);
            await settled();
          }),
        ).toBe(0);

        rulesWithoutIt();
        const fresh = await unlocked();
        await fresh.folders.settings.set("work", "shared");
        fresh.lock();
        expectLevel(id, "private");
      });

      it("shows a new date from the next edit on", async () => {
        await unmark();
        const t = await secondDevice();
        await vi.waitFor(async () => expect(await isMarked()).toBe(true));
        const dateOf = async () =>
          (await t.notes.list()).find((n) => n.note_id === id)?.updated_at as string;
        const before = await dateOf();
        await t.notes.updateMetadata(id, { frontmatter: { a: "b" } });
        expect((await dateOf()) > before).toBe(true);
      });

      it("a refused mark is not tried again on every list", async () => {
        await unmark();
        let tries = 0;
        intercept((method, path) => {
          if (method !== "POST" || path !== "/notes/batch") return null;
          tries++;
          return new Response("{}", { status: 500 });
        });
        const t = await secondDevice();
        await vi.waitFor(() => expect(tries).toBeGreaterThan(0));
        await settled();
        const first = tries;
        for (let n = 0; n < 3; n++) await t.notes.list();
        await settled();
        expect(tries).toBe(first);
        expect(await isMarked()).toBe(false);
      });
    });
  });

  it.each([
    ["into a private folder", "diary/n"],
    ["out of every folder", null],
  ])("a shared note moved %s is taken back from agents, and its rule goes", async (_, to) => {
    const id = await make("n");
    await setNote("n", "shared");
    expectLevel(id, "shared");

    await move(id, to);

    await expectLeft({ notes: [id], rules: [] });
  });

  it.each<[string, string, (id: string) => Promise<unknown>]>([
    ["it is given a path", "home/my plan", (id) => move(id, "home/my plan")],
    ["notes with no folder are filed", "Inbox/my plan", () => dirs().fileUnfiled("Inbox")],
  ])("a note taken out of its folder keeps its name, sealed, until %s", async (_, path, file) => {
    const id = await make("work/my plan");

    await move(id, null);

    const [unfiled] = await transport.notes.list();
    expect(unfiled).toMatchObject({ path: null, unfiled_name: "my plan" });
    expect(server.stored()).not.toContain("my plan");

    await file(id);

    const [filed] = await transport.notes.list();
    expect(filed?.path).toBe(path);
    expect(filed?.unfiled_name).toBeUndefined();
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

      await setFolder("open", "shared");
      await setFolder("top", "trusted");
      await setFolder("top/shut", "private");
      await setNote("n", "shared");

      let made = 0;
      const wasPrivate = new Set<string>();
      for (let step = 0; step < 150; step++) {
        const list = await transport.notes.list({ include_deleted: true });
        const id = list[pick(Math.max(list.length, 1))]?.note_id;
        const live = list.filter((n) => n.deleted_at === null && n.path);
        const folder = live[pick(Math.max(live.length, 1))]?.path?.split("/")[0];
        const op = pick(7);
        let detail = "";
        try {
          if (op === 0 || !id) {
            await make(path());
            made++;
          } else if (op === 1) await move(id, path());
          else if (op === 2) await transport.notes.delete(id);
          else if (op === 3) await transport.notes.restore(id);
          else if (op === 4 && folder) await dirs().delete(folder);
          else if (op === 5 && folder) await dirs().restore(folder);
          else if (op === 6 && folder) {
            const target = name();
            detail = `move ${folder} to ${target}`;
            await dirs().move(folder, target);
          }
        } catch {
          // Refusals are fine here: a move onto an occupied path, a restore of
          // something not in the trash. Refusing never opens anything.
        }
        for (const [noteId, stored] of server.notes) {
          if ((stored.seal_key ?? 0) === 0) wasPrivate.add(noteId);
          else if (wasPrivate.has(noteId)) {
            const was = list.find((n) => n.note_id === noteId)?.path;
            throw new Error(
              `run ${seed} step ${step}:${op} ${detail}: ${was} opened (${stored.access}); rules are now ${(await rulePaths()).join(", ")}`,
            );
          }
        }
      }
      // The rules can still be read: a run over ones that cannot proves nothing.
      await rulePaths();
      expect(wasPrivate.size).toBeGreaterThan(0);
      expect(made).toBeGreaterThan(0);
    });
  });
});
