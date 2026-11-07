/**
 * A move that lands with no answer, through Keep mine: the person's typing goes under key 1.
 *
 * Same root as lost-move-answer.test.ts (a move that lands with no answer
 * keeps the old place in the record), reached through Keep mine: a save
 * G9 refuses as `stale_key` no longer carries `sharing_changed`, so the card offers
 * Keep mine, and Keep mine's `overwriting` read counts as `opened` when
 * `gate.vouches`. That ends the private mark and takes the server's key for the head.
 *
 * Attack:
 *  1. This device (D) creates a note at own/a (private) and the person opens it.
 *  2. D moves it to priv/b. The server applies the batch and answers 502.
 *  3. Another device (E), which sees it at priv/b, shares own/. The note stays on key 0.
 *  4. The server, with a connected bridge, serves D the note on key 1: metadata at
 *     own/a and a head sealed under key 1. Nobody on D opens that head.
 *  5. The person types. The save is refused as stale (G5), the card offers Keep mine,
 *     and Keep mine reads the forged head as `opened` (vouched by own/a) and saves the
 *     person's text, typed into a note D opened under key 0, under key 1.
 */
import { fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { NoteEditor } from "@/components/notes/NoteEditor";
import { createApiClient } from "@/lib/api/client";
import type { KdfParams } from "@/lib/api/types";
import { clientIdStore } from "@/lib/client-id";
import {
  adForNoteMeta,
  adForSnapshot,
  deriveKek,
  encryptEnvelope,
  sharedKeyFor,
  unwrapContentKey,
} from "@/lib/crypto";
import { encodeMeta } from "@/lib/notes/sealed-meta";
import { forgetUnsavedEdits } from "@/lib/notes/unsaved-edits";
import { createTestSessionStore } from "@/lib/session/store";
import { transport } from "@/lib/transport";
import { createHttpTransport } from "@/lib/transport/http";
import type { Transport } from "@/lib/transport/types";
import { type FakeServer, installFakeServer } from "../../lib/transport/fake-server";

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
const SAVE_WAIT = { timeout: 5_000 };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function typeInEditor(text: string) {
  const editable = screen
    .getByTestId("note-editor-surface")
    .querySelector<HTMLElement>("[contenteditable]");
  if (!editable) throw new Error("editor contenteditable not found");
  editable.textContent = (editable.textContent ?? "") + text;
  fireEvent.input(editable, { bubbles: true });
}

describe("Keep mine after a move that landed with no answer", () => {
  let server: FakeServer;
  let mine: Transport;
  let other: Transport | undefined;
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

  beforeEach(async () => {
    for (const r of records) r.clear();
    server = installFakeServer(KDF);
    mine = await device(0);
    vi.spyOn(transport.notes, "patchBody").mockImplementation((id, input) =>
      mine.notes.patchBody(id, input),
    );
    vi.spyOn(transport.notes, "readBody").mockImplementation((id, opts) =>
      mine.notes.readBody(id, opts),
    );
  });
  afterEach(() => {
    mine.lock();
    other?.lock();
    other = undefined;
    vi.restoreAllMocks();
    forgetUnsavedEdits();
  });

  async function run(lose: boolean): Promise<number[]> {
    const note = await mine.notes.createNote({ body: "secret", path: "own/a" });
    await mine.notes.list();
    const id = note.note_id;
    const opened = await mine.notes.readBody(id, { fresh: true, opened: true });
    render(() => (
      <NoteEditor
        initialSnapshot={opened}
        structure={null}
        onConflictReload={vi.fn()}
        onConflictKeepMine
      />
    ));

    // 2. The move lands; with `lose`, its answer does not.
    const spy = globalThis.fetch as unknown as MockInstance<typeof fetch>;
    const inner = spy.getMockImplementation();
    if (!inner) throw new Error("no fake server");
    let landed = false;
    spy.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if ((init?.method ?? "GET") !== "POST" || !path.endsWith("/notes/batch") || landed) {
        return inner(input, init);
      }
      const res = await inner(input, init);
      landed = res.ok;
      return lose ? json(502, { code: "server_error", message: "bad gateway" }) : res;
    });
    await mine.notes.updateMetadata(id, { path: "priv/b" }).catch(() => undefined);
    spy.mockImplementation(inner);
    expect(landed).toBe(true);

    // 3. The person shares own/ on another device; the note is at priv/b there.
    other = await device(1);
    await other.notes.list();
    await other.folders.settings.set("own", "shared");
    const row = server.notes.get(id);
    if (!row) throw new Error("no row");
    expect(row.seal_key ?? 0).toBe(0);

    // 4. A connected bridge seals metadata and a head under key 1; D is served those.
    const door = server.wraps[0];
    if (!door) throw new Error("no door");
    const content = unwrapContentKey(
      door.wrapped_key,
      await deriveKek(PASSPHRASE, door.kdf_params),
      ACCOUNT,
    );
    const k1 = sharedKeyFor(content, 1);
    row.meta = encryptEnvelope(
      encodeMeta({ path: "own/a", frontmatter: {}, structure: null }),
      k1,
      adForNoteMeta(id),
    );
    row.seal_key = 1;
    row.access = "shared";
    row.snapshot = {
      snapshot_id: "snap_forged",
      payload: encryptEnvelope(
        new TextEncoder().encode("forged"),
        k1,
        adForSnapshot(id, "snap_forged"),
      ),
      op_count: 0,
      seal_key: 1,
    };
    await mine.notes.list();
    await mine.folders.dirs.list().catch(() => undefined);
    server.calls.length = 0;

    // 5. The person types; a card comes up; they choose Keep mine if offered.
    typeInEditor(" MY PRIVATE TYPING");
    await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
    const keep = screen.queryByRole("button", { name: /keep mine/i });
    if (keep) fireEvent.click(keep);
    await new Promise((r) => setTimeout(r, 1500));
    const seals = server.calls
      .filter((c) => c.method === "PATCH")
      .map((c) => (c.body?.snapshot as { seal_key?: number } | undefined)?.seal_key ?? 0);
    return seals;
  }

  it("control: with the move's answer, nothing goes under the shared key", async () => {
    expect((await run(false)).filter((k) => k > 0)).toEqual([]);
  });

  it("the person's typing is not sealed under the shared key", async () => {
    expect((await run(true)).filter((k) => k > 0)).toEqual([]);
  });
});
