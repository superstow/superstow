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
 * track-changes suggestion marks — additions bright + underlined, deletions
 * faint + struck through. The diff is monochrome: it reads by text decoration
 * and weight, never colour (no red/green). Whitespace (including newlines) is
 * preserved via `pre-wrap` so the prose structure reads naturally rather than
 * as a `+`/`-` line diff. Editing happens in the Result view (the real editor);
 * this surface is for reading what the proposal changes.
 */
export function SuggestionView(props: Props) {
  return (
    <div class="flex-1 min-h-0 overflow-y-auto px-8 pt-2 pb-12">
      <div class="mx-auto w-full max-w-[1000px] bg-paper border border-hairline-2 rounded-lg shadow-paper px-12 pt-12 pb-20">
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
                      <span
                        class="text-fg-tertiary line-through decoration-[rgba(255,255,255,0.32)]"
                        data-diff="removed"
                      >
                        {seg.text}
                      </span>
                    }
                  >
                    <span
                      class="text-fg underline decoration-[rgba(255,255,255,0.42)] underline-offset-[3px]"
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
