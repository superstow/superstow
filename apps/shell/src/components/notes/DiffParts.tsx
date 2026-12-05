import { For } from "solid-js";
import type { CompactPart } from "@/lib/diff/compact";

/**
 * An inline diff as running text: removed text struck out, added text
 * underlined, and unchanged text that was left out as an ellipsis. The diff
 * reads by its marks, not by colour.
 */
export function DiffParts(props: { readonly parts: ReadonlyArray<CompactPart> }) {
  return (
    <For each={props.parts}>
      {(part) =>
        part.kind === "gap" ? (
          <span class="text-fg-tertiary">
            <span aria-hidden="true">{" … "}</span>
            <span class="sr-only">(unchanged text left out)</span>
          </span>
        ) : part.kind === "added" ? (
          <ins class="note-proposal__added">{part.text}</ins>
        ) : part.kind === "removed" ? (
          <del class="note-proposal__removed">{part.text}</del>
        ) : (
          <span>{part.text}</span>
        )
      }
    </For>
  );
}
