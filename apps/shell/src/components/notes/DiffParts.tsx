import { createMemo, For } from "solid-js";
import { revealPieces, showHidden } from "@/components/reviewing/hidden-marks";
import type { CompactPart } from "@/lib/diff/compact";

/**
 * An inline diff as running text: removed text struck out, added text
 * underlined, and unchanged text that was left out as an ellipsis. The diff
 * reads by its marks, not by colour. Characters that show as nothing, or turn
 * text around, show as named marks, as in the review diff.
 */
export function DiffParts(props: { readonly parts: ReadonlyArray<CompactPart> }) {
  // A gap stands in as a line break: what it left out is not a neighbour.
  const revealed = createMemo(() =>
    revealPieces(
      props.parts.map((part) => (part.kind === "gap" ? "\n" : part.text)),
      { multiline: true },
    ),
  );
  return (
    <For each={props.parts}>
      {(part, i) =>
        part.kind === "gap" ? (
          <span class="text-fg-tertiary">
            <span aria-hidden="true">{" … "}</span>
            <span class="sr-only">(unchanged text left out)</span>
          </span>
        ) : part.kind === "added" ? (
          <ins class="note-proposal__added">{showHidden(revealed()[i()] ?? [])}</ins>
        ) : part.kind === "removed" ? (
          <del class="note-proposal__removed">{showHidden(revealed()[i()] ?? [])}</del>
        ) : (
          <span>{showHidden(revealed()[i()] ?? [])}</span>
        )
      }
    </For>
  );
}
