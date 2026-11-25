import { useNavigate } from "@solidjs/router";
import { createMemo, createResource, For, Show } from "solid-js";
import { FrontmatterYamlField } from "@/components/notes/FrontmatterYamlField";
import { NoteOriginView } from "@/components/notes/NoteOriginView";
import { RightPane } from "@/components/primitives/RightPane";
import type { AgentProvenance, Frontmatter } from "@/lib/api/types";
import { groupBackrefs, referencedBy } from "@/lib/notes/backrefs";
import { noteDisplayName } from "@/lib/notes/display-name";
import { type BridgeLookup, noteOrigin } from "@/lib/notes/origin";
import { createNotesStore } from "@/lib/notes/store";
import { transport } from "@/lib/transport";

type Props = {
  frontmatter: Frontmatter;
  /** The current note's id, for the reverse-lookup ("Referenced by") panel. */
  noteId?: string;
  /** Agent origin, when the note was created from an accepted proposal. */
  origin?: AgentProvenance;
  /** An import wrote the note. */
  imported?: true;
  /** Persist a frontmatter edit; a returned save reports its failure inline. */
  onChange: (next: Frontmatter) => unknown;
  /** Hide the pane (the top bar's frontmatter toggle shows it again). */
  onClose: () => void;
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

  // Reverse lookup: notes whose refs point at this one, grouped by key. Pure
  // over the live notes list (plaintext frontmatter the client already holds).
  const navigate = useNavigate();
  const backrefGroups = createMemo(() =>
    props.noteId ? groupBackrefs(referencedBy(props.noteId, store.liveNotes())) : [],
  );

  return (
    <RightPane label="Frontmatter" onCollapse={props.onClose}>
      <FrontmatterYamlField frontmatter={props.frontmatter} onChange={props.onChange} />

      {/* ── referenced by (reverse lookup) ── */}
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
