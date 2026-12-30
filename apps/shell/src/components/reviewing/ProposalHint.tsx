import { createSignal, For, Show } from "solid-js";
import type { ProposalHint as Hint } from "@/lib/api/types";
import { ProposalPath } from "./ProposalPath";

type Props = {
  hint: Hint;
};

const KIND_LABEL: Record<Hint["kind"], string> = {
  stale_read: "Note changed since the agent read it",
  refs_deleted: "References deleted notes",
};

const MOVED_LABEL = "The agent gave another place for this note";

/** A move's stale read: the note is not where the agent says it read it. */
const movedHint = (hint: Hint) => hint.kind === "stale_read" && hint.now_at !== undefined;

/**
 * Inline hint rendered below a proposal body. Each kind has its own
 * minimal disclosure: stale_read names the paragraph the agent read
 * that has since changed; refs_deleted lists the now-broken paths.
 *
 * Discriminator narrowed via a local switch so the typed payload
 * flows into a dedicated renderer per kind.
 */
export function ProposalHint(props: Props) {
  const [expanded, setExpanded] = createSignal(false);
  const label = () => (movedHint(props.hint) ? MOVED_LABEL : KIND_LABEL[props.hint.kind]);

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
          {renderDetail(props.hint)}
        </div>
      </Show>
    </div>
  );
}

function renderDetail(hint: Hint) {
  switch (hint.kind) {
    case "stale_read":
      return <StaleReadDetail hint={hint} />;
    case "refs_deleted":
      return <RefsDeletedDetail hint={hint} />;
  }
}

function StaleReadDetail(props: { hint: Extract<Hint, { kind: "stale_read" }> }) {
  if (movedHint(props.hint)) {
    return (
      <p>
        The agent says it read the note at <ProposalPath text={props.hint.note_path || "Unfiled"} />
        . The note is now at <ProposalPath text={props.hint.now_at ?? "Unfiled"} />.
      </p>
    );
  }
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
