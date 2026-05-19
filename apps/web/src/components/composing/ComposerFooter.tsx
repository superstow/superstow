import type { Node } from "prosemirror-model";
import { createMemo } from "solid-js";
import { type SaveState, SaveStatus } from "@/components/primitives/SaveStatus";
import { computeDocStats } from "@/lib/editor/doc-stats";

type Props = {
  doc: Node;
  saveState: SaveState;
};

/**
 * Footer strip under the composer editor. Surfaces word/char/ref counts
 * — the rough prompt-budget feel a composer author needs — alongside
 * the save state pulled in from the editor.
 */
export function ComposerFooter(props: Props) {
  const stats = createMemo(() => computeDocStats(props.doc));

  return (
    <div
      class="flex items-center justify-between gap-4 pt-3 border-t border-hairline-2"
      data-testid="composer-footer"
    >
      <div class="flex items-center gap-4 font-mono text-caption text-fg-tertiary">
        <span data-testid="composer-footer-words">
          {stats().words} {stats().words === 1 ? "word" : "words"}
        </span>
        <span aria-hidden="true">·</span>
        <span data-testid="composer-footer-chars">
          {stats().chars} {stats().chars === 1 ? "char" : "chars"}
        </span>
        <span aria-hidden="true">·</span>
        <span data-testid="composer-footer-refs">
          {stats().refs} {stats().refs === 1 ? "ref" : "refs"}
        </span>
      </div>
      <SaveStatus state={props.saveState} />
    </div>
  );
}
