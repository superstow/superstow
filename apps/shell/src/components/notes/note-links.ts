import { useNavigate } from "@solidjs/router";
import { type Accessor, createMemo } from "solid-js";
import type { LinkSuggestSource } from "@/components/notes/LinkSuggest";
import type { NoteMetadata } from "@/lib/api/types";
import type { LinkHere, WikilinkHandlers } from "@/lib/editor/wikilinks";
import { createLinkedNote, LinkedNoteError } from "@/lib/notes/create-linked";
import { linkIndex, parseInner, resolveLink, sameNoteHeading } from "@/lib/notes/links";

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
    if (to?.note_id === opts.noteId()) {
      if (link.heading) here.scrollToHeading(link.heading);
      return;
    }
    if (to) {
      const state: LinkState | undefined = link.heading ? { heading: link.heading } : undefined;
      navigate(`/notes/${to.note_id}`, state ? { state } : undefined);
      return;
    }
    if (!opts.create || creating) return;
    creating = true;
    try {
      const made = await createLinkedNote(link);
      navigate(`/notes/${made.note_id}`);
    } catch (err) {
      opts.onError?.(err instanceof LinkedNoteError ? err.message : "Couldn't make that note.");
    } finally {
      creating = false;
    }
  }

  return {
    resolves,
    open: (inner, here) => void open(inner, here),
    suggest: { notes: opts.notes, path: opts.path },
  };
}
