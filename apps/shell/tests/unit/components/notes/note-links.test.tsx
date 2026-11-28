/**
 * What a link in a note's text names and what opening it does: its note at
 * its heading, a heading in this note, or, for one naming no note, a new note
 * at the path it gives.
 */

import { createMemoryHistory, MemoryRouter, Route, useLocation } from "@solidjs/router";
import { render, waitFor } from "@solidjs/testing-library";
import { createEffect, createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNoteLinks, linkedHeading, type NoteLinks } from "@/components/notes/note-links";
import type { NoteMetadata } from "@/lib/api/types";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

function note(id: string, path: string | null): NoteMetadata {
  return {
    note_id: id,
    path,
    frontmatter: {},
    structure: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
  };
}

const NOTES = [note("plan", "Launch plan"), note("self", "work/Pricing")];

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetNotesStoreForTests();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

function setup(create = true, notes: () => ReadonlyArray<NoteMetadata> = () => NOTES) {
  const history = createMemoryHistory();
  history.set({ value: "/notes/self" });
  let links!: NoteLinks;
  let state: unknown = null;
  const errors: Array<string | null> = [];
  render(() => (
    <MemoryRouter history={history}>
      <Route
        path="*"
        component={() => {
          const location = useLocation();
          links = createNoteLinks({
            noteId: () => "self",
            path: () => "work/Pricing",
            notes,
            create,
            onError: (m) => errors.push(m),
          });
          createEffect(() => {
            state = location.state;
          });
          return null;
        }}
      />
    </MemoryRouter>
  ));
  const here = { scrollToHeading: vi.fn(() => true) };
  return { history, links, here, errors, state: () => state };
}

describe("createNoteLinks", () => {
  it("knows which links name a note, from the note's own folder", () => {
    const { links } = setup();
    const resolves = links.resolves();
    expect(resolves("Launch plan|the plan")).toBe(true);
    expect(resolves("launch plan#Goals")).toBe(true);
    expect(resolves("#Goals")).toBe(true);
    expect(resolves("Nowhere")).toBe(false);
  });

  it("opens the note a link names, carrying its heading", async () => {
    const opened = setup();
    const { history, links, here } = opened;
    links.open("Launch plan#Goals|the plan", here);
    await waitFor(() => expect(history.get()).toBe("/notes/plan"));
    await waitFor(() => expect(linkedHeading(opened.state())).toBe("Goals"));
    expect(here.scrollToHeading).not.toHaveBeenCalled();
  });

  it("scrolls to a heading in this note rather than opening it again", () => {
    const { history, links, here } = setup();
    links.open("#Tiers", here);
    links.open("Pricing#Tiers", here);
    expect(here.scrollToHeading).toHaveBeenCalledTimes(2);
    expect(here.scrollToHeading).toHaveBeenCalledWith("Tiers");
    expect(history.get()).toBe("/notes/self");
  });

  it("makes the note an unresolved link names, at its path, and opens it", async () => {
    const { history, links, here } = setup();
    links.open("ideas/Roadmap", here);
    await waitFor(async () => {
      const made = (await transport.notes.list()).find((n) => n.path === "ideas/Roadmap");
      expect(made).toBeDefined();
      expect(history.get()).toBe(`/notes/${made?.note_id}`);
    });
  });

  it("says why it could not make one, and makes nothing in a review", async () => {
    const { links, here, errors } = setup();
    links.open("bad//name", here);
    await waitFor(() => expect(errors.at(-1)).toMatch(/Can't make/));

    const review = setup(false);
    review.links.open("Elsewhere", review.here);
    await new Promise((r) => setTimeout(r, 10));
    expect((await transport.notes.list()).some((n) => n.path === "Elsewhere")).toBe(false);
  });
});

describe("createNoteLinks embeds", () => {
  it("resolve from the note being edited, or from the note they are in", () => {
    const { links } = setup();
    expect(links.embeds.hostId()).toBe("self");
    expect(links.embeds.resolve("Launch plan#Goals|x", null)).toEqual({
      noteId: "plan",
      name: "Launch plan",
      heading: "Goals",
    });
    expect(links.embeds.resolve("#Tiers", null)).toEqual({
      noteId: "self",
      name: "Pricing",
      heading: "Tiers",
    });
    expect(links.embeds.resolve("#Goals", "plan")).toEqual({
      noteId: "plan",
      name: "Launch plan",
      heading: "Goals",
    });
    expect(links.embeds.resolve("Nowhere", null)).toBeNull();
  });

  it("open their note at its heading, or scroll to one in this note", async () => {
    const opened = setup();
    const { history, links, here } = opened;
    links.embeds.open({ noteId: "self", name: "Pricing", heading: "Tiers" }, here);
    expect(here.scrollToHeading).toHaveBeenCalledWith("Tiers");
    links.embeds.open({ noteId: "plan", name: "Launch plan", heading: "Goals" }, here);
    await waitFor(() => expect(history.get()).toBe("/notes/plan"));
    await waitFor(() => expect(linkedHeading(opened.state())).toBe("Goals"));
  });

  it("check held text again once the notes change, and not before", async () => {
    const made = await transport.notes.createNote({ body: "one", path: "Shown" });
    const [notes, setNotes] = createSignal<ReadonlyArray<NoteMetadata>>(NOTES);
    const { links } = setup(true, notes);
    links.embeds.load([made.note_id]);
    await waitFor(() => expect(links.embeds.text(made.note_id)).toMatchObject({ kind: "text" }));
    const spy = vi.spyOn(transport.notes, "textsForLinks");
    links.embeds.load([made.note_id]);
    await new Promise((r) => setTimeout(r, 0));
    expect(spy).not.toHaveBeenCalled();
    setNotes([...NOTES]);
    links.embeds.load([made.note_id]);
    await new Promise((r) => setTimeout(r, 0));
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it("read text through the session's decrypted bodies", async () => {
    const made = await transport.notes.createNote({ body: "# Hi\n\nthere", path: "Shown" });
    const { links } = setup();
    expect(links.embeds.text(made.note_id)).toEqual({ kind: "loading" });
    links.embeds.load([made.note_id]);
    await waitFor(() =>
      expect(links.embeds.text(made.note_id)).toEqual({ kind: "text", text: "# Hi\n\nthere" }),
    );
  });
});

describe("linkedHeading", () => {
  it("reads the heading a link left, and nothing else", () => {
    expect(linkedHeading({ heading: "Goals" })).toBe("Goals");
    expect(linkedHeading({ heading: " " })).toBeNull();
    expect(linkedHeading({ heading: 3 })).toBeNull();
    expect(linkedHeading(null)).toBeNull();
    expect(linkedHeading(undefined)).toBeNull();
  });
});
