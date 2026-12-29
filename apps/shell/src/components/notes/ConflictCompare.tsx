import { createMemo, createResource, Match, Switch } from "solid-js";
import { compactDiff } from "@/lib/diff/compact";
import { diffInline } from "@/lib/diff/inline";
import { DiffParts } from "./DiffParts";

/** Unchanged text kept either side of a change, as in the history diff. */
const DIFF_CONTEXT = 120;

/**
 * The conflict card's two versions side by side as one diff, so choosing
 * between them is not blind: text only in yours struck out, text only in
 * theirs underlined.
 */
export function ConflictCompare(props: {
  readonly versions: () => Promise<{ mine: string; theirs: string }>;
}) {
  const [texts] = createResource(() => props.versions());
  const parts = createMemo(() => {
    // Only once read: reading it sooner takes the whole page away until then.
    const t = texts.state === "ready" ? texts() : undefined;
    return t ? compactDiff(diffInline(t.mine, t.theirs), DIFF_CONTEXT) : [];
  });
  return (
    <section
      aria-label="Your version and theirs"
      class="mb-6 rounded-md border border-hairline-2 p-3 font-sans text-body text-fg"
    >
      <p class="m-0 mb-2 text-caption text-fg-tertiary">
        Struck out: only in yours. Underlined: only in theirs.
      </p>
      <Switch>
        <Match when={texts.loading}>
          <p class="m-0 text-caption text-fg-tertiary">Loading…</p>
        </Match>
        <Match when={texts.error}>
          <p class="m-0 text-caption text-warning">
            Their version could not be loaded. Check your connection and try again.
          </p>
        </Match>
        <Match when={parts().every((p) => p.kind === "equal")}>
          <p class="m-0 text-caption text-fg-tertiary">The two versions have the same text.</p>
        </Match>
        <Match when={true}>
          <div class="whitespace-pre-wrap break-words">
            <DiffParts parts={parts()} />
          </div>
        </Match>
      </Switch>
    </section>
  );
}
