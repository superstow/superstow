import { For, type JSX, Show } from "solid-js";
import { DocumentSurface } from "@/components/notes/DocumentSurface";
import type { InlineSegment } from "@/lib/diff/inline";

type Props = {
  /** Inline diff of the target note's current body vs the proposed/edited body. */
  segments: ReadonlyArray<InlineSegment>;
  /** Mono meta line under the paper top — mirrors the editor's. */
  meta?: JSX.Element;
};

/**
 * Read-only "Changes" view for an edit proposal: the proposed body rendered as
 * track-changes suggestion marks — additions accent-underlined, deletions
 * struck through in a muted danger tone. Whitespace (including newlines) is
 * preserved via `pre-wrap` so the prose structure reads naturally rather than
 * as a `+`/`-` line diff. Editing happens in the Result view (the real editor);
 * this surface is for reading what the proposal changes.
 */
export function SuggestionView(props: Props) {
  return (
    <div class="flex-1 min-h-0 overflow-y-auto px-8 pt-2 pb-12">
      <div class="mx-auto w-full max-w-[760px] bg-paper border border-hairline-2 rounded-lg shadow-paper px-12 pt-12 pb-20">
        <Show when={props.meta}>
          <p class="font-mono text-[11px] text-fg-tertiary tracking-[0.02em] flex gap-[14px] mb-9">
            {props.meta}
          </p>
        </Show>
        <DocumentSurface>
          <div class="whitespace-pre-wrap" data-testid="suggestion-view">
            <For each={props.segments}>
              {(seg) => (
                <Show when={seg.kind !== "equal"} fallback={<span>{seg.text}</span>}>
                  <Show
                    when={seg.kind === "added"}
                    fallback={
                      <span class="text-danger line-through decoration-1" data-diff="removed">
                        {seg.text}
                      </span>
                    }
                  >
                    <span
                      class="bg-accent-soft text-accent-text border-b border-accent rounded-[2px]"
                      data-diff="added"
                    >
                      {seg.text}
                    </span>
                  </Show>
                </Show>
              )}
            </For>
          </div>
        </DocumentSurface>
      </div>
    </div>
  );
}
