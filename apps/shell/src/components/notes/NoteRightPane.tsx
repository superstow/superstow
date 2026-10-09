import { useNavigate } from "@solidjs/router";
import { createMemo, createResource, For, Show } from "solid-js";
import { FrontmatterYamlField } from "@/components/notes/FrontmatterYamlField";
import { RightPane } from "@/components/primitives/RightPane";
import type { AgentProvenance, Frontmatter } from "@/lib/api/types";
import { shortSessionId } from "@/lib/format/id";
import { groupBackrefs, referencedBy } from "@/lib/notes/backrefs";
import { noteDisplayName } from "@/lib/notes/display-name";
import { createNotesStore } from "@/lib/notes/store";
import { transport } from "@/lib/transport";

type Props = {
  frontmatter: Frontmatter;
  /** The current note's id, for the reverse-lookup ("Referenced by") panel. */
  noteId?: string;
  /** Agent origin, when the note was created from an accepted proposal. */
  origin?: AgentProvenance;
  /** Persist a frontmatter edit; a returned save reports its failure inline. */
  onChange: (next: Frontmatter) => unknown;
  /** Collapse the pane (the toolbar's show-details button reopens it). */
  onClose: () => void;
};

/**
 * The note's right drawer: its frontmatter as plain YAML, the notes that point
 * at it, and where it came from when an agent created it.
 */
export function NoteRightPane(props: Props) {
  const store = createNotesStore();

  // Resolve the origin pairing's human label. Fetch only when the note has an
  // origin; read `.latest` (never the suspending accessor) per the explorer
  // reactivity rule, since this pane renders under the shell's Suspense.
  const [pairings] = createResource(
    () => (props.origin ? "origin" : null),
    () => transport.pairings.list(),
    { initialValue: [] },
  );
  const originLabel = (): string | null => {
    const o = props.origin;
    if (!o) return null;
    return (
      (pairings.latest ?? []).find((p) => p.pairing_id === o.pairing_id)?.label ?? o.pairing_id
    );
  };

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
                      class="w-full text-left px-3 py-[5px] font-sans text-[12.5px] text-fg-secondary cursor-pointer bg-transparent transition-colors duration-fast ease-remstow hover:text-fg hover:bg-surface focus-ring"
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

      {/* ── origin (read-only agent provenance) ── */}
      <Show when={props.origin}>
        {(origin) => (
          <section class="pt-3 mt-1 border-t border-hairline-3" data-testid="note-origin">
            {/* A definition list ties the "origin" label to its value for
                assistive tech (the value is immutable provenance, not a field). */}
            <dl class="px-3 m-0">
              <dt class="font-mono text-[10.5px] text-fg-tertiary tracking-[0.04em] mb-1.5">
                origin
              </dt>
              <dd class="m-0 font-mono text-[12px] text-fg-secondary">
                from {originLabel()}
                <Show when={origin().model}>{(m) => <span> · {m()}</span>}</Show>
                <Show when={origin().session_id}>
                  {(s) => <span> · {shortSessionId(s())}</span>}
                </Show>
              </dd>
              <Show when={origin().prompt_hint}>
                {(h) => (
                  <dd class="m-0 font-sans text-caption text-fg-tertiary italic mt-0.5">{h()}</dd>
                )}
              </Show>
            </dl>
          </section>
        )}
      </Show>
    </RightPane>
  );
}
