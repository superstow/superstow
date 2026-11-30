import { useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { FrontmatterHelp } from "@/components/notes/FrontmatterHelp";
import { FrontmatterYamlField } from "@/components/notes/FrontmatterYamlField";
import { NoteOriginView } from "@/components/notes/NoteOriginView";
import { RightPane } from "@/components/primitives/RightPane";
import type { AgentProvenance, Frontmatter } from "@/lib/api/types";
import { groupBackrefs, mentionedIn, referencedBy } from "@/lib/notes/backrefs";
import { createLinkedNote, LinkedNoteError } from "@/lib/notes/create-linked";
import { noteDisplayName } from "@/lib/notes/display-name";
import { type Link, linkIndex, outgoingLinks } from "@/lib/notes/links";
import { type BridgeLookup, noteOrigin } from "@/lib/notes/origin";
import { createNotesStore } from "@/lib/notes/store";
import { refreshTextLinks, textLinksState } from "@/lib/notes/text-link-index";
import { noteHref } from "@/lib/routes";
import { transport } from "@/lib/transport";

/** How long the notes must sit still before their text is read again. */
const TEXT_LINKS_SETTLE_MS = 250;

type Props = {
  frontmatter: Frontmatter;
  /** The current note's id: where its links are resolved from, and the
   *  target of the "referenced by" list. */
  noteId?: string;
  /** Agent origin, when the note was created from an accepted proposal. */
  origin?: AgentProvenance;
  /** An import wrote the note. */
  imported?: true;
  /** Persist a frontmatter edit; a returned save reports its failure inline. */
  onChange: (next: Frontmatter) => unknown;
};

/**
 * The note's right drawer: its frontmatter as plain YAML, the notes that point
 * at it, and where it came from: an agent's bridge, an import, or Superstow.
 */
export function NoteRightPane(props: Props) {
  const store = createNotesStore();

  // Resolve the origin bridge's current name. Fetch only when an agent made the
  // note; read `.latest` (never the suspending accessor) per the explorer
  // reactivity rule, since this pane renders under the shell's Suspense.
  const [pairings] = createResource(
    () => (props.origin ? "origin" : null),
    () => transport.pairings.list(),
    { initialValue: [] },
  );
  const bridges = (): BridgeLookup =>
    // `.latest` throws on an errored resource, so the error is asked first.
    pairings.error
      ? { state: "failed" }
      : pairings.loading
        ? { state: "loading" }
        : { state: "ready", pairings: pairings.latest };
  const origin = () => noteOrigin({ origin: props.origin, imported: props.imported }, bridges());

  // Notes whose frontmatter links resolve to this one, grouped by key. Pure
  // over the live notes list (frontmatter the client already holds).
  const navigate = useNavigate();
  const backrefGroups = createMemo(() =>
    props.noteId ? groupBackrefs(referencedBy(props.noteId, store.liveNotes())) : [],
  );

  // Links in other notes' text that resolve to this one, each with its line.
  // Read from the bodies search decrypts, only while the drawer is open (the
  // first read fetches every note's text), and again as the notes change.
  const ui = useWorkspaceUi();
  createEffect(() => {
    if (!props.noteId || (ui && !ui.infoOpen())) return;
    const ids = store.liveNotes().map((n) => n.note_id);
    const timer = setTimeout(() => refreshTextLinks(ids), TEXT_LINKS_SETTLE_MS);
    onCleanup(() => clearTimeout(timer));
  });
  const textLinks = textLinksState;
  const mentions = createMemo(() =>
    props.noteId ? mentionedIn(props.noteId, store.liveNotes(), textLinks().links) : [],
  );
  // Said while the text is still being read, for a note that can be linked
  // to: until then the list may be missing links.
  const textLinksPending = createMemo(() => {
    const status = textLinks().status;
    if (status !== "idle" && status !== "loading") return false;
    return store.liveNotes().some((n) => n.note_id === props.noteId);
  });

  // This note's own frontmatter links, resolved from where it sits.
  const ownPath = createMemo(
    () => store.allNotes().find((n) => n.note_id === props.noteId)?.path ?? null,
  );
  const links = createMemo(() =>
    outgoingLinks(props.frontmatter, ownPath(), linkIndex(store.liveNotes())),
  );
  const unresolvedHint = `links-unresolved-${createUniqueId()}`;
  const [creating, setCreating] = createSignal(false);
  const [createError, setCreateError] = createSignal<string | null>(null);

  /** Make the note an unresolved link names, at the path it gives (a bare
   *  or anchored name: the top level), and open it. */
  async function createLinked(link: Link) {
    if (creating()) return;
    setCreating(true);
    setCreateError(null);
    try {
      const made = await createLinkedNote(link);
      navigate(noteHref(made.note_id));
    } catch (err) {
      setCreateError(err instanceof LinkedNoteError ? err.message : "Couldn't make that note.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <RightPane label="Frontmatter" info={<FrontmatterHelp />}>
      <FrontmatterYamlField
        frontmatter={props.frontmatter}
        onChange={props.onChange}
        links={{ notes: store.liveNotes, path: ownPath }}
      />

      {/* ── links from this note's frontmatter ── */}
      <Show when={links().length > 0}>
        <section class="pb-2" data-testid="links-from">
          <p class="px-3 font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] mb-1">
            links to
          </p>
          <span id={unresolvedHint} class="sr-only">
            No note yet. Opens a new one.
          </span>
          <For each={links()}>
            {(out) => (
              <div class="flex items-baseline gap-2 px-3 min-w-0" data-testid="links-from-row">
                <span class="font-mono text-[10px] text-fg-tertiary/80 shrink-0 max-w-[40%] truncate">
                  {out.key}
                </span>
                <button
                  type="button"
                  class="min-w-0 flex-1 truncate text-left py-[5px] font-sans text-[12.5px] cursor-pointer bg-transparent transition-colors duration-fast ease-superstow hover:text-fg hover:bg-surface focus-ring disabled:cursor-wait"
                  classList={{
                    "text-fg-secondary": out.note !== null,
                    "text-fg-tertiary italic": out.note === null,
                  }}
                  data-unresolved={out.note === null ? "" : undefined}
                  aria-describedby={out.note === null ? unresolvedHint : undefined}
                  title={out.note === null ? "No note yet. Opens a new one." : undefined}
                  disabled={out.note === null && creating()}
                  onClick={() => {
                    const to = out.note;
                    if (to) navigate(noteHref(to.note_id));
                    else void createLinked(out.link);
                  }}
                >
                  {out.link.target}
                </button>
              </div>
            )}
          </For>
          <Show when={createError()}>
            {(message) => (
              <p class="px-3 mt-1 font-sans text-caption text-warning" role="alert">
                {message()}
              </p>
            )}
          </Show>
        </section>
      </Show>

      {/* ── referenced by: the notes that link here ── */}
      <Show when={backrefGroups().length > 0 || mentions().length > 0 || textLinksPending()}>
        <section class="pt-3 mt-1 border-t border-hairline-3" data-testid="referenced-by">
          <p class="px-3 font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] mb-1.5">
            referenced by
          </p>
          <For each={backrefGroups()}>
            {(group) => (
              <div class="mb-1.5">
                <p class="px-3 font-mono text-[10px] text-fg-tertiary/80">{group.key}</p>
                <For each={group.notes}>
                  {(note) => (
                    <button
                      type="button"
                      class="w-full text-left px-3 py-[5px] font-sans text-[12.5px] text-fg-secondary cursor-pointer bg-transparent transition-colors duration-fast ease-superstow hover:text-fg hover:bg-surface focus-ring"
                      onClick={() => navigate(noteHref(note.note_id))}
                      data-testid="referenced-by-row"
                    >
                      {noteDisplayName(note)}
                    </button>
                  )}
                </For>
              </div>
            )}
          </For>
          <Show when={mentions().length > 0}>
            <div class="mb-1.5" data-testid="mentioned-in">
              <p class="px-3 font-mono text-[10px] text-fg-tertiary/80">in text</p>
              <For each={mentions()}>
                {(mention) => (
                  <button
                    type="button"
                    class="w-full text-left px-3 py-[5px] cursor-pointer bg-transparent transition-colors duration-fast ease-superstow hover:bg-surface focus-ring group"
                    onClick={() => navigate(noteHref(mention.note.note_id))}
                    data-testid="mentioned-in-row"
                  >
                    <span class="block truncate font-sans text-[12.5px] text-fg-secondary group-hover:text-fg">
                      {noteDisplayName(mention.note)}
                    </span>
                    <span class="block truncate font-sans text-caption text-fg-tertiary">
                      {mention.line}
                    </span>
                  </button>
                )}
              </For>
            </div>
          </Show>
          <Show when={textLinksPending()}>
            <p
              class="px-3 font-sans text-caption text-fg-tertiary"
              data-testid="mentioned-in-loading"
            >
              Still reading note text for links.
            </p>
          </Show>
          <Show when={textLinks().status === "failed" || !textLinks().complete}>
            <p
              class="px-3 font-sans text-caption text-fg-tertiary"
              data-testid="mentioned-in-partial"
            >
              Some notes' text could not be read, so links in it are not listed.
            </p>
          </Show>
        </section>
      </Show>

      {/* ── origin (read-only provenance, on every note) ── */}
      <NoteOriginView origin={origin()} />
    </RightPane>
  );
}
