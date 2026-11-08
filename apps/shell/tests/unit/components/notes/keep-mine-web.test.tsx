/**
 * Keep mine on the web transport, against the fake server that refuses a stale
 * base as the real one does. The editor suite runs on the in-memory fake
 * transport, which is why Keep mine looping on the web went unseen there.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import type { DecryptedSnapshot, Transport } from "@/lib/transport/types";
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

async function webTab(): Promise<Transport> {
  const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
  const tab = createHttpTransport({ api, draftBackend: {} as never });
  await tab.unlock({ passphrase: PASSPHRASE, accountId: ACCOUNT, kdfParams: KDF });
  return tab;
}

function typeInEditor(text: string) {
  const editable = screen
    .getByTestId("note-editor-surface")
    .querySelector<HTMLElement>("[contenteditable]");
  if (!editable) throw new Error("editor contenteditable not found");
  editable.textContent = (editable.textContent ?? "") + text;
  fireEvent.input(editable, { bubbles: true });
}

/** The text the editor shows. */
const editorText = () => screen.getByTestId("note-editor-surface").textContent ?? "";

/** Another tab saves `body` over whatever the note's head is now. */
async function theyWrite(tab: Transport, noteId: string, body: string) {
  const head = await tab.notes.readBody(noteId, { fresh: true });
  await tab.notes.patchBody(noteId, {
    body,
    previousSnapshotId: head.snapshotId,
    opCount: head.opCount + 1,
  });
}

/** Wait out the editor's debounce and the save it starts. */
const SAVE_WAIT = { timeout: 5_000 };

/** The note's head as the server has it, read by the other tab. */
async function headBody(tab: Transport, noteId: string): Promise<string> {
  return (await tab.notes.readBody(noteId, { fresh: true })).body;
}

describe("Keep mine on the web", () => {
  let mine: Transport;
  let theirs: Transport;
  let noteId: string;

  beforeEach(async () => {
    installFakeServer(KDF);
    mine = await webTab();
    theirs = await webTab();
    noteId = (await mine.notes.createNote({ body: "Hello" })).note_id;
    // The editor speaks to the singleton; route the calls it makes to this tab.
    vi.spyOn(transport.notes, "patchBody").mockImplementation((id, input) =>
      mine.notes.patchBody(id, input),
    );
    vi.spyOn(transport.notes, "readBody").mockImplementation((id, opts) =>
      mine.notes.readBody(id, opts),
    );
  });

  afterEach(() => {
    mine.lock();
    theirs.lock();
    vi.restoreAllMocks();
    forgetUnsavedEdits();
  });

  async function openAndConflict() {
    const opened = await mine.notes.readBody(noteId, { opened: true });
    render(() => (
      <NoteEditor
        initialSnapshot={opened}
        structure={null}
        onConflictReload={vi.fn()}
        onConflictKeepMine
      />
    ));
    await theyWrite(theirs, noteId, "Their version");
    typeInEditor(" mine");
    await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
  }

  it("saves my version over theirs, and the card goes away", async () => {
    await openAndConflict();

    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));

    await waitFor(async () => expect(await headBody(theirs, noteId)).toContain("mine"), SAVE_WAIT);
    expect(await headBody(theirs, noteId)).not.toContain("Their version");
    expect(screen.queryByText(/still here, unsaved/i)).toBeNull();
  });

  it("200: a newer version reaching the page while Keep mine reads is not saved over", async () => {
    const opened = await mine.notes.readBody(noteId, { opened: true });
    const [snap, setSnap] = createSignal<DecryptedSnapshot>(opened);
    let release: () => void = () => undefined;
    const slow = new Promise<void>((r) => {
      release = r;
    });
    vi.mocked(transport.notes.readBody).mockImplementation(async (id, opts) => {
      if (opts?.overwriting) await slow;
      return mine.notes.readBody(id, opts);
    });
    render(() => (
      <NoteEditor
        initialSnapshot={snap()}
        structure={null}
        onConflictReload={vi.fn()}
        onConflictKeepMine
      />
    ));
    await theyWrite(theirs, noteId, "Their version");
    typeInEditor(" mine");
    await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await theyWrite(theirs, noteId, "Newest version");
    setSnap(await mine.notes.readBody(noteId, { fresh: true }));
    release();
    await new Promise((r) => setTimeout(r, 100));

    expect(vi.mocked(transport.notes.patchBody)).toHaveBeenCalledTimes(1);
    expect(await headBody(theirs, noteId)).toBe("Newest version");
    // 209: my typing is still on the page, and the card still offers it.
    expect(editorText()).toContain("mine");
    expect(screen.getByText(/still here, unsaved/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await waitFor(async () => expect(await headBody(theirs, noteId)).toContain("mine"), SAVE_WAIT);
  });

  it("209: a newer version reaching the page while the card is up keeps my typing", async () => {
    const opened = await mine.notes.readBody(noteId, { opened: true });
    const [snap, setSnap] = createSignal<DecryptedSnapshot>(opened);
    render(() => (
      <NoteEditor
        initialSnapshot={snap()}
        structure={null}
        onConflictReload={vi.fn()}
        onConflictKeepMine
      />
    ));
    await theyWrite(theirs, noteId, "Their version");
    typeInEditor(" mine");
    await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
    await theyWrite(theirs, noteId, "Newest version");
    setSnap(await mine.notes.readBody(noteId, { fresh: true }));
    await new Promise((r) => setTimeout(r, 50));

    expect(editorText()).toContain("mine");
    expect(screen.getByText(/still here, unsaved/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await waitFor(async () => expect(await headBody(theirs, noteId)).toContain("mine"), SAVE_WAIT);
    expect(vi.mocked(transport.notes.patchBody)).toHaveBeenCalledTimes(2);
  });

  it("typing while Keep mine reads their version is kept too", async () => {
    let release: () => void = () => undefined;
    const slow = new Promise<void>((r) => {
      release = r;
    });
    vi.mocked(transport.notes.readBody).mockImplementation(async (id, opts) => {
      if (opts?.overwriting) await slow;
      return mine.notes.readBody(id, opts);
    });
    await openAndConflict();
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    typeInEditor(" more");
    release();

    await waitFor(async () => expect(await headBody(theirs, noteId)).toContain("more"), SAVE_WAIT);
    expect(await headBody(theirs, noteId)).not.toContain("Their version");
  });

  it("shows the card again, and overwrites nothing, if theirs moves after the card", async () => {
    await openAndConflict();
    // A third version lands after the card went up: Keep mine was not chosen
    // over this one.
    await theyWrite(theirs, noteId, "A later version");

    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));

    await waitFor(
      () => expect(vi.mocked(transport.notes.patchBody)).toHaveBeenCalledTimes(2),
      SAVE_WAIT,
    );
    expect(await screen.findByText(/still here, unsaved/i)).toBeInTheDocument();
    expect(await headBody(theirs, noteId)).toBe("A later version");

    // Chosen again, now against the version the card was shown for.
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await waitFor(async () => expect(await headBody(theirs, noteId)).toContain("mine"), SAVE_WAIT);
  });
});

/**
 * The read that sets up Keep mine is not the person opening their version: they
 * never see it. A copy under the shared key that a connected bridge and the server
 * put in place must not end the note's private mark, or Keep mine would seal the
 * person's private typing under a key the bridge holds.
 */
describe("Keep mine on a note the server says was shared behind its back", () => {
  let server: FakeServer;
  let tab: Transport;

  beforeEach(async () => {
    server = installFakeServer(KDF);
    const data = new Map<string, string>();
    const api = createApiClient({ sessionStore: createTestSessionStore(), clientIdStore });
    tab = createHttpTransport({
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
    vi.spyOn(transport.notes, "patchBody").mockImplementation((id, input) =>
      tab.notes.patchBody(id, input),
    );
    vi.spyOn(transport.notes, "readBody").mockImplementation((id, opts) =>
      tab.notes.readBody(id, opts),
    );
  });

  afterEach(() => {
    tab.lock();
    vi.restoreAllMocks();
    forgetUnsavedEdits();
  });

  it("never seals my private typing under the shared key", async () => {
    await tab.folders.settings.set("work", "shared");
    const note = await tab.notes.createNote({ body: "secret", path: "own/a" });
    await tab.notes.list();
    const opened = await tab.notes.readBody(note.note_id, { fresh: true, opened: true });
    render(() => (
      <NoteEditor
        initialSnapshot={opened}
        structure={null}
        onConflictReload={vi.fn()}
        onConflictKeepMine
      />
    ));
    const door = server.wraps[0];
    if (!door) throw new Error("no door");
    const content = unwrapContentKey(
      door.wrapped_key,
      await deriveKek(PASSPHRASE, door.kdf_params),
      ACCOUNT,
    );
    const key = sharedKeyFor(content, 1);
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("no row");
    row.meta = encryptEnvelope(
      encodeMeta({ path: "work/a", frontmatter: {}, structure: null }),
      key,
      adForNoteMeta(note.note_id),
    );
    row.seal_key = 1;
    row.access = "shared";
    row.snapshot = {
      snapshot_id: "snap_forged",
      payload: encryptEnvelope(
        new TextEncoder().encode("forged"),
        key,
        adForSnapshot(note.note_id, "snap_forged"),
      ),
      op_count: 0,
      seal_key: 1,
    };
    await tab.notes.list();
    server.calls.length = 0;

    typeInEditor(" my private typing");
    // Saving on top of it again cannot help, so the card says so, with no Keep mine.
    await screen.findByText(/sharing changed somewhere else/i, undefined, SAVE_WAIT);
    expect(screen.queryByRole("button", { name: /keep mine/i })).toBeNull();
    const patches = () => server.calls.filter((c) => c.method === "PATCH");
    const seals = patches().map(
      (c) => (c.body?.snapshot as { seal_key?: number } | undefined)?.seal_key ?? 0,
    );
    expect(seals.filter((k) => k > 0)).toEqual([]);
  });
});

/**
 * The note was re-sealed under the shared key since it was opened: another device of
 * the person's shared its folder, or a server replayed rows the person's own device
 * once wrote. This device cannot tell the two apart, and only the person opening the
 * note ends its private mark, so Keep mine seals nothing under the shared key. It
 * does not loop either: the card says what to do.
 */
describe("Keep mine on a note re-sealed under the shared key since it was opened", () => {
  const records = [new Map<string, string>(), new Map<string, string>()];
  let server: FakeServer;
  let mine: Transport;
  let other: Transport | undefined;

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

  function edit(opened: Awaited<ReturnType<Transport["notes"]["readBody"]>>) {
    render(() => (
      <NoteEditor
        initialSnapshot={opened}
        structure={null}
        onConflictReload={vi.fn()}
        onConflictKeepMine
      />
    ));
  }

  const sharedSeals = () =>
    server.calls
      .filter((c) => c.method === "PATCH")
      .map((c) => (c.body?.snapshot as { seal_key?: number } | undefined)?.seal_key ?? 0)
      .filter((k) => k > 0);

  async function keepMineAndWait() {
    typeInEditor(" MY PRIVATE TYPING");
    await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
    const keep = screen.queryByRole("button", { name: /keep mine/i });
    if (keep) fireEvent.click(keep);
    await screen.findByText(/sharing changed somewhere else/i, undefined, SAVE_WAIT);
  }

  it("203: after another device shared the folder this device put it in, Keep mine saves", async () => {
    // Put there by a move of this device's, not by the create.
    const note = await mine.notes.createNote({ body: "secret", path: "inbox/a" });
    await mine.notes.list();
    await mine.notes.updateMetadata(note.note_id, { path: "own/a" });
    await mine.notes.list();
    edit(await mine.notes.readBody(note.note_id, { fresh: true, opened: true }));
    other = await device(1);
    await other.notes.list();
    await other.folders.settings.set("own", "shared");
    await mine.notes.list();

    typeInEditor(" mine");
    await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));

    const shared = other;
    await waitFor(
      async () => expect(await headBody(shared, note.note_id)).toContain("mine"),
      SAVE_WAIT,
    );
    expect(server.notes.get(note.note_id)?.snapshot.seal_key).toBe(1);
    expect(screen.queryByText(/still here, unsaved/i)).toBeNull();
  });

  it("after another device put it there and shared the folder: nothing under the shared key, and no loop", async () => {
    other = await device(1);
    const note = await other.notes.createNote({ body: "secret", path: "own/a" });
    await mine.notes.list();
    edit(await mine.notes.readBody(note.note_id, { fresh: true, opened: true }));
    await other.notes.list();
    await other.folders.settings.set("own", "shared");
    await mine.notes.list();
    server.calls.length = 0;

    await keepMineAndWait();

    expect(sharedSeals()).toEqual([]);
    expect(screen.queryByRole("button", { name: /keep mine/i })).toBeNull();
  });

  it("after the server replays an old place of the note in a folder shared now", async () => {
    // Shared once at work/a, then moved to the private own/a, by this device.
    const note = await mine.notes.createNote({ body: "draft", path: "work/a" });
    await mine.notes.list();
    const row = server.notes.get(note.note_id);
    if (!row) throw new Error("no row");
    const metaAtWork = row.meta;
    await mine.folders.settings.set("work", "shared");
    await mine.notes.list();
    const sharedRow = { meta: row.meta, snapshot: { ...row.snapshot } };
    await mine.notes.updateMetadata(note.note_id, { path: "own/a" });
    await mine.notes.list();
    edit(await mine.notes.readBody(note.note_id, { fresh: true, opened: true }));

    // The server serves the old private row at work/a, then the old shared one.
    row.meta = metaAtWork;
    row.seal_key = 0;
    row.access = "private";
    await mine.notes.list();
    row.meta = sharedRow.meta;
    row.seal_key = 1;
    row.access = "shared";
    row.snapshot = sharedRow.snapshot;
    await mine.notes.list();
    server.calls.length = 0;

    await keepMineAndWait();

    expect(sharedSeals()).toEqual([]);
  });
});
