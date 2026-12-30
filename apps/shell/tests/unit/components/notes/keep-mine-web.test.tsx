/**
 * Keep mine on the web transport, against the fake server that refuses a stale
 * base as the real one does. The editor suite runs on the in-memory fake
 * transport, which is why Keep mine looping on the web went unseen there.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteEditor } from "@/components/notes/NoteEditor";
import { NetworkError } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { adForNoteMeta, adForSnapshot, encryptEnvelope, sharedKeyFor } from "@/lib/crypto";
import { relinkOpenEditor } from "@/lib/notes/open-editors";
import { encodeMeta } from "@/lib/notes/sealed-meta";
import { flushOpenEditors, forgetUnsavedEdits } from "@/lib/notes/unsaved-edits";
import { transport } from "@/lib/transport";
import { createMemoryKv } from "@/lib/transport/idb-kv";
import type { DecryptedSnapshot, Transport } from "@/lib/transport/types";
import { installLockQueue } from "../../../support/web-locks";
import { type FakeServer, installFakeServer } from "../../lib/transport/fake-server";
import {
  contentKey,
  intercept,
  TEST_KDF as KDF,
  unlockedHttpTransport as webTab,
} from "../../lib/transport/harness";

function typeInEditor(text: string) {
  const editable = screen
    .getByTestId("note-editor-surface")
    .querySelector<HTMLElement>("[contenteditable]");
  if (!editable) throw new Error("editor contenteditable not found");
  editable.textContent = (editable.textContent ?? "") + text;
  fireEvent.input(editable, { bubbles: true });
}

/** Type at the end of the note's last line, which keeps the link above it. */
function typeOn(text: string) {
  const line = [...document.querySelectorAll("[contenteditable] p")].at(-1);
  (line?.firstChild as Text).data += text;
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
    vi.spyOn(transport.notes, "isPrivateHere").mockImplementation((id) =>
      mine.notes.isPrivateHere(id),
    );
  });

  afterEach(() => {
    mine.lock();
    theirs.lock();
    vi.restoreAllMocks();
    forgetUnsavedEdits();
  });

  /// The same card, not a silent overwrite, is what text left unsaved by a page
  /// that is gone meets. Whether it may be saved at all is the transport's to say,
  /// and after a reload it knows the head the text was typed on only from the draft.
  it.each([
    "private",
    "shared",
  ] as const)("asks before text restored after a reload replaces theirs: a %s note", async (access) => {
    const records = new Map<string, string>();
    const drafts = createMemoryKv();
    const page = () => webTab({ deviceBackend: createMemoryKv(records), draftBackend: drafts });
    mine = await page();
    await mine.folders.settings.set("work", access);
    noteId = (await mine.notes.createNote({ body: "Hello", path: "work/a" })).note_id;
    const typedOn = await mine.notes.readBody(noteId, { opened: true });
    await mine.noteDrafts.save({
      noteId,
      id: "gone",
      body: "Hello mine",
      baseSnapshotId: typedOn.snapshotId,
      typedPrivate: mine.notes.isPrivateHere(noteId),
      updatedAt: Date.now(),
    });
    mine.lock();
    await theirs.notes.list();
    await theyWrite(theirs, noteId, "Their version");

    mine = await page();
    vi.spyOn(transport.noteDrafts, "list").mockImplementation((id) => mine.noteDrafts.list(id));
    await mine.notes.list();
    const opened = await mine.notes.readBody(noteId, { opened: true });
    render(() => <NoteEditor initialSnapshot={opened} onConflictReload={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
    expect(editorText()).toContain("Hello mine");
    expect(await headBody(theirs, noteId)).toBe("Their version");

    fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
    await waitFor(async () => expect(await headBody(theirs, noteId)).toBe("Hello mine"), SAVE_WAIT);
  });

  // A move elsewhere on the page rewrites the links in this note, as saved, in the
  // same write. What the editor holds has the same rewrite, so it is no conflict.
  it.each<[string, boolean, () => Promise<void>]>([
    ["nothing typed", false, async () => {}],
    ["typing not sent yet", true, async () => typeOn(" mine")],
    [
      "a save on its way that the move overtakes",
      true,
      async () => {
        let late = false;
        let landed = () => {};
        const moved = new Promise<void>((resolve) => {
          landed = resolve;
        });
        intercept(async (method, path, _body, send) => {
          if (path === "/notes/batch") {
            const answer = await send();
            landed();
            // The save is refused before the move's own answer is here.
            await new Promise((r) => setTimeout(r, 100));
            expect(screen.queryByText(/still here, unsaved/i)).toBeNull();
            return answer;
          }
          if (late || method !== "PATCH") return null;
          late = true;
          await moved;
          return send();
        });
        typeOn(" mine");
        await waitFor(() => expect(late).toBe(true), SAVE_WAIT);
      },
    ],
  ])("follows a link rewritten under the editor, with %s", async (_what, typed, type) => {
    const target = (await mine.notes.createNote({ body: "", path: "Plan" })).note_id;
    noteId = (await mine.notes.createNote({ body: "See [[Plan]].\n\nHello", path: "Open" }))
      .note_id;
    const opened = await mine.notes.readBody(noteId, { opened: true });
    render(() => <NoteEditor initialSnapshot={opened} onConflictReload={vi.fn()} />);
    await type();
    const overtake = mine.notes.updateMetadata(target, { path: "Plan B" });
    // Whatever closes the page now, the saved text has its links.
    await waitFor(async () => expect(await headBody(theirs, noteId)).toContain("[[Plan B]]"));
    await overtake;
    if (typed) {
      const both = async () =>
        expect(await headBody(theirs, noteId)).toBe("See [[Plan B]].\n\nHello mine");
      await waitFor(both, SAVE_WAIT);
    } else {
      await new Promise((r) => setTimeout(r, 1_800));
      expect(vi.mocked(transport.notes.patchBody)).not.toHaveBeenCalled();
      typeOn(" mine");
      await waitFor(
        async () => expect(await headBody(theirs, noteId)).toContain("mine"),
        SAVE_WAIT,
      );
    }
    expect(screen.queryByText(/still here, unsaved/i)).toBeNull();
  });

  async function openAndConflict() {
    const opened = await mine.notes.readBody(noteId, { opened: true });
    render(() => <NoteEditor initialSnapshot={opened} onConflictReload={vi.fn()} />);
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
    render(() => <NoteEditor initialSnapshot={snap()} onConflictReload={vi.fn()} />);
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
    render(() => <NoteEditor initialSnapshot={snap()} onConflictReload={vi.fn()} />);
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
    tab = await webTab({ deviceBackend: createMemoryKv(new Map()) });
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
    render(() => <NoteEditor initialSnapshot={opened} onConflictReload={vi.fn()} />);
    const content = await contentKey(server);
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

  function device(index: number): Promise<Transport> {
    const data = records[index] as Map<string, string>;
    return webTab({ deviceBackend: createMemoryKv(data) });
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
    render(() => <NoteEditor initialSnapshot={opened} onConflictReload={vi.fn()} />);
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

/**
 * Text put back is saved by a page that did not see it typed, so what was true of
 * the note as it was typed has to come with it. The server and a connected bridge
 * can show the note as shared again: none of that text may then go under the
 * shared key, whatever head its editor was open on.
 */
describe("text typed while its note was private, put back on a note shown as shared", () => {
  const records = [new Map<string, string>(), new Map<string, string>()];
  let drafts = createMemoryKv();
  const realTimeout = globalThis.setTimeout;
  let server: FakeServer;
  let mine: Transport;
  let noteId: string;

  const page = (device = 0) =>
    webTab({
      deviceBackend: createMemoryKv(records[device] as Map<string, string>),
      draftBackend: drafts,
    });

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    for (const r of records) r.clear();
    drafts = createMemoryKv();
    server = installFakeServer(KDF);
    mine = await page();
    online();
    vi.spyOn(transport.notes, "readBody").mockImplementation((id, opts) =>
      mine.notes.readBody(id, opts),
    );
    vi.spyOn(transport.notes, "isPrivateHere").mockImplementation((id) =>
      mine.notes.isPrivateHere(id),
    );
    vi.spyOn(transport.notes, "resealedHere").mockImplementation((id, head) =>
      mine.notes.resealedHere(id, head),
    );
    vi.spyOn(transport.noteDrafts, "save").mockImplementation((d) => mine.noteDrafts.save(d));
    vi.spyOn(transport.noteDrafts, "list").mockImplementation((id) => mine.noteDrafts.list(id));
    vi.spyOn(transport.noteDrafts, "delete").mockImplementation((id, d) =>
      mine.noteDrafts.delete(id, d),
    );
    await mine.folders.settings.set("work", "shared");
    noteId = (await mine.notes.createNote({ body: "Hello", path: "work/a" })).note_id;
    await mine.notes.list();
  });

  afterEach(() => {
    mine.lock();
    vi.useRealTimers();
    vi.restoreAllMocks();
    forgetUnsavedEdits();
  });

  function online() {
    vi.spyOn(transport.notes, "patchBody").mockImplementation((id, input) =>
      mine.notes.patchBody(id, input),
    );
  }

  function offline() {
    vi.spyOn(transport.notes, "patchBody").mockRejectedValue(
      new NetworkError("/notes", new TypeError("Failed to fetch")),
    );
  }

  /** `ms` go by at once; then what that started runs out. */
  async function pause(ms: number) {
    await vi.advanceTimersByTimeAsync(ms);
    await new Promise((r) => realTimeout(r, 30));
  }

  async function open() {
    const opened = await mine.notes.readBody(noteId, { fresh: true, opened: true });
    return render(() => <NoteEditor initialSnapshot={opened} onConflictReload={vi.fn()} />);
  }

  async function reload() {
    document.body.replaceChildren();
    forgetUnsavedEdits();
    installLockQueue();
    mine = await page();
    await mine.notes.list();
  }

  /** The note's own head, by id, under the shared key, in a folder that is shared. */
  async function showAsShared() {
    const key = sharedKeyFor(await contentKey(server), 1);
    const row = server.notes.get(noteId);
    if (!row) throw new Error("no row");
    const { snapshot_id, op_count } = row.snapshot;
    row.meta = encryptEnvelope(
      encodeMeta({ path: "work/a", frontmatter: {}, structure: null }),
      key,
      adForNoteMeta(noteId),
    );
    row.seal_key = 1;
    row.access = "shared";
    row.snapshot = {
      snapshot_id,
      payload: encryptEnvelope(
        new TextEncoder().encode("forged"),
        key,
        adForSnapshot(noteId, snapshot_id),
      ),
      op_count,
      seal_key: 1,
    };
    await mine.notes.list();
    server.calls.length = 0;
  }

  const sharedSeals = () =>
    server.calls
      .filter((c) => c.method === "PATCH")
      .map((c) => (c.body?.snapshot as { seal_key?: number } | undefined)?.seal_key ?? 0)
      .filter((k) => k > 0);

  async function putBack(button: string) {
    fireEvent.click(await screen.findByRole("button", { name: button }));
    // Refused for what it is, or, where the gate still has the note as private, by
    // the server for the content key it went under.
    await screen.findByText(
      /typed while the note was private|sharing changed/,
      undefined,
      SAVE_WAIT,
    );
    expect(editorText()).toContain("SECRET");
    expect(sharedSeals()).toEqual([]);
  }

  // Each on a page that still has the shared head open.
  const madePrivate = [
    {
      where: "in this tab",
      move: async () => {
        await mine.notes.updateMetadata(noteId, { path: "own/a" });
        offline();
      },
    },
    {
      where: "in another tab, which this one has not heard",
      move: async () => {
        const other = await page();
        await other.notes.updateMetadata(noteId, { path: "own/a" });
        other.lock();
        offline();
      },
    },
    {
      where: "on another device, and Keep mine chosen over it",
      move: async () => {
        const other = await page(1);
        await other.notes.list();
        await other.notes.updateMetadata(noteId, { path: "own/a" });
        other.lock();
        await mine.notes.list();
        typeInEditor(" mine");
        await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
        offline();
        fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
        await pause(50);
      },
    },
  ];

  it.each(madePrivate)("made private $where: restored, typed on and restored again", async ({
    move,
  }) => {
    await open();
    await move();
    typeInEditor(" SECRET");
    // Long enough for its save to fail here too: no page is left to send one.
    await pause(1800);

    await reload();
    await showAsShared();
    online();
    await open();
    await putBack("Restore");

    typeInEditor(" more");
    await pause(700);
    await reload();
    await open();
    await putBack("Restore");
    expect(editorText()).toContain("more");
  });

  it.each(madePrivate)("made private $where: kept by the closed editor", async ({ move }) => {
    const editor = await open();
    await move();
    typeInEditor(" SECRET");
    await pause(700);
    editor.unmount();
    await pause(100);

    await showAsShared();
    online();
    await open();
    await putBack("Put it back");
  });

  it("queued in a closed editor behind a save that lands late", async () => {
    await mine.notes.updateMetadata(noteId, { path: "own/a" });
    await mine.notes.list();
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    vi.spyOn(transport.notes, "patchBody").mockImplementationOnce(async (id, input) => {
      const landed = await mine.notes.patchBody(id, input);
      await answered;
      return landed;
    });
    const editor = await open();
    typeInEditor(" first");
    await pause(1800);
    typeInEditor(" SECRET");
    await pause(50);
    editor.unmount();
    await showAsShared();
    await open();

    answer();
    await pause(200);
    expect(sharedSeals()).toEqual([]);
    await putBack("Put it back");
  });

  it("put back while another save is on the wire", async () => {
    const editor = await open();
    await mine.notes.updateMetadata(noteId, { path: "own/a" });
    offline();
    typeInEditor(" SECRET");
    await pause(700);
    editor.unmount();
    await pause(100);
    await showAsShared();

    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    online();
    vi.mocked(transport.notes.patchBody).mockImplementationOnce(async (id, input) => {
      const landed = await mine.notes.patchBody(id, input);
      await answered;
      return landed;
    });
    await open();
    typeInEditor(" x");
    await pause(1800);
    server.calls.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Put it back" }));
    answer();
    await pause(3000);
    expect(sharedSeals()).toEqual([]);
    await putBack("Put it back");
  });

  /** The editor over a note with a link in it, and a way to bring it a newer head. */
  async function openLinked() {
    const head = await mine.notes.readBody(noteId, { fresh: true });
    await mine.notes.patchBody(noteId, {
      body: "See [[old]].\n\nHello",
      previousSnapshotId: head.snapshotId,
      opCount: head.opCount + 1,
    });
    const opened = await mine.notes.readBody(noteId, { fresh: true, opened: true });
    const [snap, setSnap] = createSignal<DecryptedSnapshot>(opened);
    render(() => <NoteEditor initialSnapshot={snap()} onConflictReload={vi.fn()} />);
    return () => setSnap({ ...opened, snapshotId: "snap-elsewhere" });
  }

  /** Type SECRET, the end of it while a save is out that then fails with `error`. */
  async function typeThroughFailingSave(error: Error) {
    let fail = () => {};
    vi.mocked(transport.notes.patchBody).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(error);
        }),
    );
    typeOn(" SEC");
    await pause(1800);
    typeOn("RET");
    await pause(1800);
    fail();
    await pause(50);
  }

  async function typeOffline() {
    offline();
    typeOn(" SECRET");
    await pause(1800);
  }
  const unreachable = () => new NetworkError("/notes", new TypeError("Failed to fetch"));
  const moved = () => new ApiErrorResponse(409, { code: "conflict", message: "moved" });

  async function typeIntoConflict() {
    vi.spyOn(transport.notes, "patchBody").mockRejectedValue(moved());
    typeOn(" SECRET");
    await pause(1800);
  }
  const goOnline = () => window.dispatchEvent(new Event("online"));
  const relink = () => relinkOpenEditor(noteId, () => "renamed", null);

  // What the person did last, and what this app then does on its own.
  const byNobody = [
    { typed: "offline", by: "back online", type: typeOffline, act: goOnline },
    { typed: "offline", by: "a lock", type: typeOffline, act: flushOpenEditors },
    { typed: "offline", by: "a link rewritten", type: typeOffline, act: relink },
    {
      typed: "while a save was out that then lost its connection",
      by: "back online",
      type: () => typeThroughFailingSave(unreachable()),
      act: goOnline,
    },
    {
      typed: "while a save was out that then lost its connection",
      by: "a lock",
      type: () => typeThroughFailingSave(unreachable()),
      act: flushOpenEditors,
    },
    {
      typed: "while a save was out that then met a conflict",
      by: "a lock",
      type: () => typeThroughFailingSave(moved()),
      act: flushOpenEditors,
    },
    {
      typed: "just before a version from elsewhere",
      by: "a link rewritten",
      type: async (bringNewer: () => void) => {
        typeOn(" SECRET");
        await pause(500);
        bringNewer();
        await pause(50);
      },
      act: relink,
    },
    { typed: "into a conflict", by: "a link rewritten", type: typeIntoConflict, act: relink },
    // The text on the page was read while the note was private: nothing is typed, and
    // the whole of it is what a save would share.
    { typed: "nothing", by: "a link rewritten", type: async () => {}, act: relink, kept: "Hello" },
    {
      typed: "into a conflict, then Mod-S with nothing left to send",
      by: "a link rewritten",
      type: async () => {
        await typeIntoConflict();
        const editable = document.querySelector("[contenteditable]") as HTMLElement;
        fireEvent.keyDown(editable, { key: "s", code: "KeyS", keyCode: 83, ctrlKey: true });
        await pause(50);
      },
      act: relink,
    },
  ];

  // Another tab opened it as shared, which ends the private mark in the record the
  // two share. The person does nothing more in this one.
  it.each(byNobody)("typed $typed, sent by nobody's hand: $by", async ({
    type,
    act,
    kept = "SECRET",
  }) => {
    await mine.notes.updateMetadata(noteId, { path: "own/a" });
    await mine.notes.list();
    const bringNewer = await openLinked();
    await type(bringNewer);

    await showAsShared();
    const other = await page();
    await other.notes.list();
    await other.notes.readBody(noteId, { fresh: true, opened: true });
    await pause(50);
    other.lock();
    // Writing a draft looks at the record, and leaves this page's own mark.
    const [draft] = await mine.noteDrafts.list(noteId);
    if (draft) await mine.noteDrafts.save(draft);
    await mine.notes.readBody(noteId, { fresh: true });
    expect(mine.notes.isPrivateHere(noteId)).toBe(true);
    await mine.notes.list();
    // This page reads the record with any other write, then, as a search's warm-up
    // does, the note.
    await mine.notes.createNote({ body: "another", path: "own/b" });
    await mine.notes.readBody(noteId, { fresh: true });
    server.calls.length = 0;
    online();
    act();
    await pause(1800);
    expect(sharedSeals()).toEqual([]);
    const refused = screen.getByTestId("editor-refused");
    expect(refused).toHaveTextContent(/typed while the note was private/);
    expect(refused).toHaveTextContent(/typing more.*asks/i);
    expect(editorText()).toContain(kept);
    expect(await mine.noteDrafts.list(noteId)).toHaveLength(1);

    // A keystroke after that asks first, and shares nothing until the person answers.
    typeOn(" more");
    await pause(1800);
    expect(sharedSeals()).toEqual([]);
    expect(screen.getByText(/shared with agents now/i)).toBeInTheDocument();
    expect(editorText()).toContain(kept);

    // Answered: all of it goes with the note, shared with agents.
    fireEvent.click(screen.getByRole("button", { name: /keep mine, share it with agents/i }));
    await pause(1800);
    expect(screen.queryByText(/shared with agents now/i)).toBeNull();
    expect(await headBody(mine, noteId)).toContain(`${kept} more`);
    expect(server.notes.get(noteId)?.snapshot.seal_key).toBe(1);
  });

  it.each(byNobody)("a note never private is saved all the same: typed $typed, $by", async ({
    type,
    act,
    kept = "SECRET",
  }) => {
    const bringNewer = await openLinked();
    await type(bringNewer);
    online();
    act();
    await pause(1800);
    expect(screen.queryByTestId("editor-refused")).toBeNull();
    expect(await headBody(mine, noteId)).toContain(kept);
    expect(server.notes.get(noteId)?.snapshot.seal_key).toBe(1);
  });

  /** The note opened as shared in another tab, which ends the private mark in the record
   *  the two share, and read here as a search's warm-up does, after a write of this
   *  page's own has read that record. */
  async function openedAsSharedElsewhere() {
    const other = await page();
    await other.notes.list();
    await other.notes.readBody(noteId, { fresh: true, opened: true });
    await pause(50);
    other.lock();
    await mine.notes.createNote({ body: "another", path: "own/b" });
    await mine.notes.readBody(noteId, { fresh: true });
  }

  /** Answers a patch only once `answer` is called, as one on the wire does. */
  function holdNextSave() {
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    vi.mocked(transport.notes.patchBody).mockImplementationOnce(async (id, input) => {
      await answered;
      return mine.notes.patchBody(id, input);
    });
    return answer;
  }

  // Typed while the note was private here; then it is shown as shared and opened so
  // elsewhere, and the person saves by hand. Nothing typed goes under the shared key.
  const byHand = [
    {
      by: "Keep mine, after the note was read again in place under the typing",
      run: async () => {
        const opened = await mine.notes.readBody(noteId, { fresh: true, opened: true });
        const [snap, setSnap] = createSignal<DecryptedSnapshot>(opened);
        render(() => <NoteEditor initialSnapshot={snap()} onConflictReload={vi.fn()} />);
        offline();
        typeInEditor(" SECRET");
        await pause(1800);
        const row = server.notes.get(noteId);
        if (!row) throw new Error("no row");
        row.snapshot = { ...row.snapshot, snapshot_id: crypto.randomUUID() };
        await showAsShared();
        online();
        // An accept, an undo or a version restored reads the note again, as opened.
        setSnap(await mine.notes.readBody(noteId, { fresh: true, opened: true }));
        await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
        fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
        await pause(1800);
        expect(screen.getByTestId("editor-refused")).toHaveTextContent(
          /typed while the note was private/,
        );
        expect(editorText()).toContain("SECRET");
      },
    },
    {
      by: "Keep mine, after its save failed and another tab opened it as shared",
      run: async () => {
        await open();
        offline();
        typeInEditor(" SECRET");
        await pause(1800);
        await showAsShared();
        await openedAsSharedElsewhere();
        online();
        vi.mocked(transport.notes.patchBody).mockRejectedValueOnce(
          new ApiErrorResponse(409, { code: "conflict", message: "moved" }),
        );
        window.dispatchEvent(new Event("online"));
        await screen.findByText(/still here, unsaved/i, undefined, SAVE_WAIT);
        fireEvent.click(screen.getByRole("button", { name: /keep mine/i }));
        await pause(1800);
        expect(screen.getByTestId("editor-refused")).toHaveTextContent(
          /typed while the note was private/,
        );
        expect(editorText()).toContain("SECRET");
      },
    },
    {
      by: "a save sent as the editor closed, and it was opened as shared meanwhile",
      run: async () => {
        const editor = await open();
        const answer = holdNextSave();
        typeInEditor(" SECRET");
        await pause(1800);
        editor.unmount();
        await showAsShared();
        await open();
        answer();
        await pause(200);
        expect(sharedSeals()).toEqual([]);
        await putBack("Put it back");
      },
    },
  ];

  it.each(byHand)("typed while private, saved by $by", async ({ run }) => {
    await mine.notes.updateMetadata(noteId, { path: "own/a" });
    await mine.notes.list();
    await run();
    expect(sharedSeals()).toEqual([]);
  });

  // Shared on this page, with text typed while it was private not yet saved. The
  // person did share it, but not that text: they are asked, in words that say so.
  const sharedHereWhile = [
    {
      what: "a save of the text had failed",
      share: async () => {
        offline();
        typeInEditor(" one");
        await pause(1800);
        await mine.folders.settings.set("own", "shared");
        online();
        window.dispatchEvent(new Event("online"));
      },
    },
    {
      what: "the text was not yet sent",
      share: async () => {
        typeInEditor(" one");
        await pause(50);
        await mine.folders.settings.set("own", "shared");
      },
    },
    {
      what: "a save of the text was waiting to be sealed",
      share: async () => {
        const answer = holdNextSave();
        typeInEditor(" one");
        await pause(1800);
        await mine.folders.settings.set("own", "shared");
        answer();
      },
    },
    {
      what: "a save of the text was sealed and on the wire",
      share: async () => {
        // The server sees the save only after the share, as a slow request is.
        const serve = vi.mocked(globalThis.fetch).getMockImplementation();
        let answer = () => {};
        const answered = new Promise<void>((resolve) => {
          answer = resolve;
        });
        let held = false;
        vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
          if (!held && init?.method === "PATCH" && String(input).includes("/notes/")) {
            held = true;
            await answered;
          }
          return (serve as typeof fetch)(input, init);
        });
        typeInEditor(" one");
        await pause(1800);
        await mine.folders.settings.set("own", "shared");
        answer();
      },
    },
    // An accept, an undo or a version restored reads the note again in place, here a
    // read a server held until after the share.
    {
      what: "the text was not yet sent, and the note was read again in place",
      share: async (readAgain: () => Promise<void>) => {
        typeInEditor(" one");
        await pause(50);
        await mine.folders.settings.set("own", "shared");
        await readAgain();
      },
    },
    {
      what: "the card had asked, and the note was read again in place",
      share: async (readAgain: () => Promise<void>) => {
        typeInEditor(" one");
        await pause(50);
        await mine.folders.settings.set("own", "shared");
        await pause(1800);
        await readAgain();
      },
    },
  ];
  const answers = [
    {
      answer: "Keep mine",
      after: async () => {
        fireEvent.click(screen.getByRole("button", { name: /keep mine, share it with agents/i }));
        await pause(100);
        expect(await headBody(mine, noteId)).toBe("Hello one two");
        expect(server.notes.get(noteId)?.snapshot.seal_key).toBe(1);
      },
    },
    {
      // The page keeps the text until the note is read again: typing on it shares none.
      answer: "Discard mine, then a keystroke before the note is read again",
      after: async () => {
        fireEvent.click(screen.getByRole("button", { name: /discard mine/i }));
        typeInEditor(" x");
        await pause(1800);
        expect(sharedSeals()).toEqual([]);
      },
    },
  ];

  it.each(
    sharedHereWhile.flatMap((row) => answers.map((a) => ({ ...row, ...a }))),
  )("shared here while $what: asks first; $answer", async ({ share, after }) => {
    await mine.notes.updateMetadata(noteId, { path: "own/a" });
    await mine.notes.list();
    const opened = await mine.notes.readBody(noteId, { fresh: true, opened: true });
    const [snap, setSnap] = createSignal<DecryptedSnapshot>(opened);
    render(() => <NoteEditor initialSnapshot={snap()} onConflictReload={vi.fn()} />);
    server.calls.length = 0;
    await share(async () => {
      setSnap(await mine.notes.readBody(noteId, { fresh: true, opened: true }));
    });
    await pause(1800);
    expect(sharedSeals()).toEqual([]);
    expect(screen.getByText(/shared this note with agents on this page/i)).toBeInTheDocument();

    typeInEditor(" two");
    await pause(1800);
    expect(sharedSeals()).toEqual([]);
    await after();
  });

  // The note is private and open with nothing unsaved; then its head moves under the
  // shared key. Typed on, the save does not land; after a reload it is restored.
  const sharedUnder = [
    {
      by: "the person, sharing the note itself here",
      share: () => mine.folders.settings.set("own/a", "shared", "file"),
      saved: true,
    },
    {
      by: "the person, sharing its folder here",
      share: () => mine.folders.settings.set("own", "shared"),
      saved: true,
    },
    {
      by: "the server alone, listing a head of its own",
      share: async () => {
        const row = server.notes.get(noteId);
        if (!row) throw new Error("no row");
        row.snapshot = { ...row.snapshot, snapshot_id: crypto.randomUUID() };
        await showAsShared();
        // Opened here as shared: that ends the private mark, so only the base the
        // text was typed on can still refuse it.
        await mine.notes.readBody(noteId, { fresh: true, opened: true });
      },
      saved: false,
    },
  ];

  it.each(sharedUnder)("typed on after it was shared by $by, then restored", async ({
    share,
    saved,
  }) => {
    noteId = (await mine.notes.createNote({ body: "Hello", path: "own/a" })).note_id;
    await mine.notes.list();
    await open();
    await pause(50);
    await share();
    await mine.notes.list();
    offline();
    typeInEditor(" two");
    await pause(1800);

    await reload();
    online();
    await open();
    server.calls.length = 0;
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));
    await pause(1800);
    if (saved) {
      expect(screen.queryByTestId("editor-refused")).toBeNull();
      expect(await headBody(mine, noteId)).toBe("Hello two");
      expect(server.notes.get(noteId)?.snapshot.seal_key).toBe(1);
    } else {
      expect(screen.getByTestId("editor-refused")).toHaveTextContent(
        /typed while the note was private/,
      );
      expect(sharedSeals()).toEqual([]);
    }
  });
});
