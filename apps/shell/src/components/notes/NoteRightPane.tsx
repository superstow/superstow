import { useNavigate } from "@solidjs/router";
import { createMemo, createResource, createSignal, createUniqueId, For, Show } from "solid-js";
import { FrontmatterHelp } from "@/components/notes/FrontmatterHelp";
import { FrontmatterYamlField } from "@/components/notes/FrontmatterYamlField";
import { NoteOriginView } from "@/components/notes/NoteOriginView";
import { RightPane } from "@/components/primitives/RightPane";
import type { AgentProvenance, Frontmatter } from "@/lib/api/types";
import { groupBackrefs, referencedBy } from "@/lib/notes/backrefs";
import { displayNameFromPath, noteDisplayName } from "@/lib/notes/display-name";
import { type Link, linkedPath, linkIndex, nameRefusal, outgoingLinks } from "@/lib/notes/links";
import { type BridgeLookup, noteOrigin } from "@/lib/notes/origin";
import { createNotesStore, refetchNotes } from "@/lib/notes/store";
import { validatePath } from "@/lib/notes/validate";
import { transport } from "@/lib/transport";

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
    const path = linkedPath(link);
    const issue = validatePath(path)[0];
    if (issue) {
      setCreateError(`Can't make "${path}": ${issue.reason}`);
      return;
    }
    const refused = nameRefusal(displayNameFromPath(path) ?? path);
    if (refused) {
      setCreateError(refused);
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const made = await transport.notes.createNote({ body: "", path });
      refetchNotes();
      navigate(`/notes/${made.note_id}`);
    } catch (err) {
      setCreateError(`Couldn't make "${path}"${errorText(err)}`);
    } finally {
      setCreating(false);
    }
  }

  return (
    <RightPane label="Frontmatter" info={<FrontmatterHelp />}>
      <FrontmatterYamlField frontmatter={props.frontmatter} onChange={props.onChange} />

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
                    if (to) navigate(`/notes/${to.note_id}`);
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
      <Show when={backrefGroups().length > 0}>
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
                      onClick={() => navigate(`/notes/${note.note_id}`)}
                      data-testid="referenced-by-row"
                    >
                      {noteDisplayName(note)}
                    </button>
                  )}
                </For>
              </div>
            )}
          </For>
        </section>
      </Show>

      {/* ── origin (read-only provenance, on every note) ── */}
      <NoteOriginView origin={origin()} />
    </RightPane>
  );
}

/** Why a create failed, as a clause after the note's name, or a full stop
 *  when nothing says why. */
function errorText(err: unknown): string {
  return err instanceof Error && err.message ? `: ${err.message}` : ".";
}
