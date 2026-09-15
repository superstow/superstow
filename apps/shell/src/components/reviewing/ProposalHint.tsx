import { createSignal, For, Show } from "solid-js";
import type { ProposalHint as Hint } from "@/lib/api/types";

export type SimilarNote = { note_id: string; path: string; similarity: number };

type Props = {
  hint: Hint;
  /** When provided, overlap hints expose an "Open side by side" affordance per
   *  similar note. */
  onOpenSideBySide?: (similar: SimilarNote) => void;
};

const KIND_LABEL: Record<Hint["kind"], string> = {
  overlap: "Overlaps existing notes",
  stale_read: "Stale read",
  refs_deleted: "References deleted notes",
};

/**
 * Inline hint rendered below a proposal body. Each kind has its own
 * minimal disclosure: overlap exposes the similar-notes list with
 * similarity scores; stale_read names the paragraph the agent read
 * that has since changed; refs_deleted lists the now-broken paths.
 *
 * Discriminator narrowed via a local switch so the typed payload
 * flows into a dedicated renderer per kind.
 */
export function ProposalHint(props: Props) {
  const [expanded, setExpanded] = createSignal(false);
  const label = () => KIND_LABEL[props.hint.kind];

  return (
    <div
      class="rounded-md border border-warning/30 bg-warning-soft px-3 py-2 flex flex-col gap-1"
      data-testid="proposal-hint"
      data-kind={props.hint.kind}
    >
      <button
        type="button"
        class="flex items-center justify-between gap-2 text-left font-sans text-caption text-fg hover:text-fg cursor-pointer focus-ring rounded-sm"
        aria-expanded={expanded() ? "true" : "false"}
        onClick={() => setExpanded((v) => !v)}
      >
        <span class="flex items-center gap-2">
          <span aria-hidden="true" class="i-iconoir-warning-triangle icon-sm text-warning" />
          <span>{label()}</span>
        </span>
        <span
          aria-hidden="true"
          class={`${expanded() ? "i-iconoir-nav-arrow-down" : "i-iconoir-nav-arrow-right"} icon-sm text-fg-tertiary`}
        />
      </button>

      <Show when={expanded()}>
        <div class="font-sans text-caption text-fg-secondary pt-1 flex flex-col gap-1">
          {renderDetail(props.hint, props.onOpenSideBySide)}
        </div>
      </Show>
    </div>
  );
}

function renderDetail(hint: Hint, onOpenSideBySide?: (similar: SimilarNote) => void) {
  switch (hint.kind) {
    case "overlap":
      return <OverlapDetail hint={hint} onOpenSideBySide={onOpenSideBySide} />;
    case "stale_read":
      return <StaleReadDetail hint={hint} />;
    case "refs_deleted":
      return <RefsDeletedDetail hint={hint} />;
  }
}

function OverlapDetail(props: {
  hint: Extract<Hint, { kind: "overlap" }>;
  onOpenSideBySide?: (similar: SimilarNote) => void;
}) {
  return (
    <ul class="flex flex-col gap-1 list-none pl-0">
      <For each={props.hint.similar_notes}>
        {(note) => (
          <li class="flex items-center justify-between gap-2 font-mono">
            <span class="text-fg-secondary truncate">{note.path}</span>
            <span class="flex items-center gap-2">
              <span class="text-fg-tertiary">{Math.round(note.similarity * 100)}%</span>
              <Show when={props.onOpenSideBySide}>
                <button
                  type="button"
                  class="font-sans text-accent-text hover:underline cursor-pointer bg-transparent border-none p-0 focus-ring rounded-sm"
                  onClick={() => props.onOpenSideBySide?.(note)}
                >
                  Open side by side
                </button>
              </Show>
            </span>
          </li>
        )}
      </For>
    </ul>
  );
}

function StaleReadDetail(props: { hint: Extract<Hint, { kind: "stale_read" }> }) {
  // Two producers share this hint. A paragraph id names the exact spot that
  // moved; its absence means the verdict is whole-note -- the version the
  // agent read (recorded at proposal time) is no longer the note's head.
  if (!props.hint.changed_paragraph_id) {
    return (
      <p>
        Written against an older version of{" "}
        <span class="font-mono text-fg-secondary">{props.hint.note_path}</span> — the note has
        changed since the agent read it.
      </p>
    );
  }
  return (
    <p>
      Paragraph <span class="font-mono text-fg-secondary">{props.hint.changed_paragraph_id}</span>{" "}
      of <span class="font-mono text-fg-secondary">{props.hint.note_path}</span> has changed since
      the agent read it.
    </p>
  );
}

function RefsDeletedDetail(props: { hint: Extract<Hint, { kind: "refs_deleted" }> }) {
  return (
    <ul class="flex flex-col gap-1 list-none pl-0">
      <For each={props.hint.deleted_note_paths}>
        {(path) => <li class="font-mono text-fg-secondary">{path}</li>}
      </For>
    </ul>
  );
}
