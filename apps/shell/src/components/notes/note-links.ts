import { useNavigate } from "@solidjs/router";
import { type Accessor, createMemo } from "solid-js";
import type { LinkSuggestSource } from "@/components/notes/LinkSuggest";
import type { NoteMetadata } from "@/lib/api/types";
import type { EmbedHandlers, EmbedTarget } from "@/lib/editor/embeds";
import type { LinkHere, WikilinkHandlers } from "@/lib/editor/wikilinks";
import { createLinkedNote, LinkedNoteError } from "@/lib/notes/create-linked";
import {
  embedText,
  embedTextsChanged,
  embedTextsVersion,
  loadEmbedTexts,
} from "@/lib/notes/embed-texts";
import {
  type LinkNote,
  linkIndex,
  linkName,
  parseInner,
  resolveLink,
  sameNoteHeading,
} from "@/lib/notes/links";
import { noteHref } from "@/lib/routes";

/** What an editor needs to open and mark the links in a note's text. */
export type NoteLinks = {
  /** Whether a link's inner text names a note, from where this note sits.
   *  A new function whenever the notes change, so the editor marks again. */
  readonly resolves: Accessor<(inner: string) => boolean>;
  /** Open a link: its note, at its heading; a heading in this note; or, for
   *  one that names no note, a new note at the path it gives. */
  readonly open: (inner: string, here: LinkHere) => void;
  /** The notes a link typed in the text can name, for suggestions. Without
   *  it nothing is suggested. */
  readonly suggest?: LinkSuggestSource;
  /** What embeds name and show, and opening one. */
  readonly embeds: NoteEmbeds;
};

/** An editor's embed handlers, and when to draw them again. */
export type NoteEmbeds = EmbedHandlers & {
  /** Changes when what an embed shows may have: the notes, or text landing. */
  readonly changed: Accessor<unknown>;
};

/** An editor's link handlers over `links`, read at each use so they follow
 *  the props they come from. Undefined when there are none. */
export function editorLinks(links: () => NoteLinks | undefined): WikilinkHandlers | undefined {
  if (!links()) return undefined;
  return {
    resolves: (inner) => links()?.resolves()(inner) ?? true,
    open: (inner, here) => links()?.open(inner, here),
  };
}

/** An editor's embed handlers over `links`, read at each use so they follow
 *  the props they come from. Undefined when there are none. */
export function editorEmbeds(links: () => NoteLinks | undefined): EmbedHandlers | undefined {
  if (!links()) return undefined;
  return {
    hostId: () => links()?.embeds.hostId() ?? null,
    resolve: (inner, from) => links()?.embeds.resolve(inner, from) ?? null,
    text: (noteId) => links()?.embeds.text(noteId) ?? { kind: "none" },
    load: (noteIds) => links()?.embeds.load(noteIds),
    open: (target, here) => links()?.embeds.open(target, here),
  };
}

/** The navigation state a link leaves for the note it opens. */
type LinkState = { readonly heading?: unknown };

/** The heading a link opened this note at, from the navigation state. */
export function linkedHeading(state: unknown): string | null {
  const heading = (state as LinkState | null | undefined)?.heading;
  return typeof heading === "string" && heading.trim() !== "" ? heading : null;
}

/**
 * The links of the note `noteId` at `path`, resolved against `notes` (the
 * live ones). `create`: an unresolved link makes its note when opened; where
 * that would be a surprise (a review), it does nothing. `onError` hears why a
 * note could not be made.
 */
export function createNoteLinks(opts: {
  readonly noteId: Accessor<string | null>;
  readonly path: Accessor<string | null>;
  readonly notes: Accessor<ReadonlyArray<NoteMetadata>>;
  readonly create: boolean;
  readonly onError?: (message: string | null) => void;
}): NoteLinks {
  const navigate = useNavigate();
  const index = createMemo(() => linkIndex(opts.notes()));
  const resolves = createMemo(() => {
    const notes = index();
    const from = opts.path();
    return (inner: string) => {
      if (sameNoteHeading(inner) !== null) return true;
      const link = parseInner(inner);
      return link !== null && resolveLink(link.target, from, notes) !== null;
    };
  });

  /** Go to note `noteId`, at `heading`: in this note, scroll there. */
  function goTo(noteId: string, heading: string | null, here: LinkHere): void {
    if (noteId === opts.noteId()) {
      if (heading) here.scrollToHeading(heading);
      return;
    }
    const state: LinkState | undefined = heading ? { heading } : undefined;
    navigate(noteHref(noteId), state ? { state } : undefined);
  }

  let creating = false;
  async function open(inner: string, here: LinkHere): Promise<void> {
    opts.onError?.(null);
    const own = sameNoteHeading(inner);
    if (own !== null) {
      here.scrollToHeading(own);
      return;
    }
    const link = parseInner(inner);
    if (!link) return;
    const to = resolveLink(link.target, opts.path(), index());
    if (to) {
      goTo(to.note_id, link.heading, here);
      return;
    }
    if (!opts.create || creating) return;
    creating = true;
    try {
      const made = await createLinkedNote(link);
      navigate(noteHref(made.note_id));
    } catch (err) {
      opts.onError?.(err instanceof LinkedNoteError ? err.message : "Couldn't make that note.");
    } finally {
      creating = false;
    }
  }

  // Embeds. Seen from the note being edited (`from` null) or from the note
  // an embed shows, whose own links and embeds resolve from where it sits.
  const target = (note: LinkNote | undefined, heading: string | null): EmbedTarget | null =>
    note ? { noteId: note.note_id, name: linkName(note) ?? "Untitled", heading } : null;
  function resolveEmbed(inner: string, from: string | null): EmbedTarget | null {
    const notes = index();
    const fromId = from ?? opts.noteId();
    const own = sameNoteHeading(inner);
    if (own !== null) return fromId === null ? null : target(notes.byId.get(fromId), own);
    const link = parseInner(inner);
    if (!link) return null;
    const fromPath = from === null ? opts.path() : (notes.byId.get(from)?.path ?? null);
    return target(resolveLink(link.target, fromPath, notes) ?? undefined, link.heading);
  }
  // A change to the notes may be a change to a note's text: what is held is
  // checked again by the first load after one.
  let loadedFor = index();
  function loadEmbeds(noteIds: ReadonlyArray<string>): void {
    const now = index();
    if (now !== loadedFor) {
      loadedFor = now;
      embedTextsChanged();
    }
    loadEmbedTexts(noteIds);
  }
  const changed = createMemo(() => [index(), embedTextsVersion()]);
  const embeds: NoteEmbeds = {
    hostId: () => opts.noteId(),
    resolve: resolveEmbed,
    text: embedText,
    load: loadEmbeds,
    open: (to, here) => goTo(to.noteId, to.heading, here),
    changed,
  };

  return {
    resolves,
    open: (inner, here) => void open(inner, here),
    suggest: { notes: opts.notes, path: opts.path },
    embeds,
  };
}
