/**
 * The text embeds show: read through the bodies search decrypts, asked for in
 * one batch however many embeds want it, kept in memory only, and dropped on
 * lock.
 */

import { EditorState } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parsedEmbedCount } from "@/lib/editor/embeds";
import { schema } from "@/lib/editor/schema";
import { markdownToDoc } from "@/lib/editor/serialise";
import { editorPlugins } from "@/lib/editor/view";
import {
  embedText,
  embedTextsChanged,
  embedTextsVersion,
  loadEmbedTexts,
  resetEmbedTexts,
} from "@/lib/notes/embed-texts";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  resetEmbedTexts();
  await unlockForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStore.signOut();
  lockForTest();
});

async function made(body: string): Promise<string> {
  return (await transport.notes.createNote({ body, path: `n-${body.length}-${Math.random()}` }))
    .note_id;
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("embed texts", () => {
  it("asks for every wanted note in one request and holds what lands", async () => {
    const a = await made("alpha");
    const b = await made("beta");
    const spy = vi.spyOn(transport.notes, "textsForLinks");
    const v0 = embedTextsVersion();
    expect(embedText(a)).toEqual({ kind: "loading" });
    loadEmbedTexts([a]);
    loadEmbedTexts([b, a]);
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(new Set(spy.mock.calls[0]?.[0])).toEqual(new Set([a, b]));
    expect(embedText(a)).toEqual({ kind: "text", text: "alpha" });
    expect(embedText(b)).toEqual({ kind: "text", text: "beta" });
    expect(embedTextsVersion()).toBeGreaterThan(v0);
  });

  it("does not ask again for text it holds, until the notes change", async () => {
    const a = await made("alpha");
    loadEmbedTexts([a]);
    await settle();
    const spy = vi.spyOn(transport.notes, "textsForLinks");
    loadEmbedTexts([a]);
    await settle();
    expect(spy).not.toHaveBeenCalled();
    embedTextsChanged();
    loadEmbedTexts([a]);
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
    // Still shown while it is checked again.
    expect(embedText(a)).toEqual({ kind: "text", text: "alpha" });
  });

  it("marks text that could not be fetched, and a note with none", async () => {
    const a = await made("alpha");
    vi.spyOn(transport.notes, "textsForLinks").mockResolvedValueOnce({
      bodies: new Map(),
      complete: false,
    });
    loadEmbedTexts([a, "gone"]);
    await settle();
    expect(embedText(a)).toEqual({ kind: "failed" });
    vi.spyOn(transport.notes, "textsForLinks").mockResolvedValueOnce({
      bodies: new Map(),
      complete: true,
    });
    embedTextsChanged();
    loadEmbedTexts(["gone"]);
    await settle();
    expect(embedText("gone")).toEqual({ kind: "none" });
  });

  it("checks again text whose first read was under way when the notes changed", async () => {
    const a = await made("alpha");
    let land: (v: { bodies: ReadonlyMap<string, string>; complete: boolean }) => void = () => {};
    const spy = vi.spyOn(transport.notes, "textsForLinks").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          land = resolve;
        }),
    );
    loadEmbedTexts([a]);
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
    // The notes change while that read is out; it then lands with what it read before.
    embedTextsChanged();
    land({ bodies: new Map([[a, "alpha"]]), complete: true });
    await settle();
    loadEmbedTexts([a]);
    await settle();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("forgets everything on reset, and drops a read that lands after it", async () => {
    const a = await made("alpha");
    loadEmbedTexts([a]);
    resetEmbedTexts();
    await settle();
    expect(embedText(a)).toEqual({ kind: "loading" });
    loadEmbedTexts([a]);
    await settle();
    expect(embedText(a)).toEqual({ kind: "text", text: "alpha" });
    resetEmbedTexts();
    expect(embedText(a)).toEqual({ kind: "loading" });
  });

  it("drops the editor's parsed copies of embedded notes on reset", () => {
    const view = new EditorView(document.createElement("div"), {
      state: EditorState.create({
        doc: markdownToDoc("![[A]]"),
        schema,
        plugins: editorPlugins(() => true, undefined, undefined, {
          hostId: () => null,
          resolve: () => ({ noteId: "a", name: "A", heading: null }),
          text: () => ({ kind: "text", text: "secret" }),
          load: () => {},
          open: () => {},
        }),
      }),
    });
    expect(parsedEmbedCount()).toBeGreaterThan(0);
    view.destroy();
    resetEmbedTexts();
    expect(parsedEmbedCount()).toBe(0);
  });
});
