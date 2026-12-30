import { createMemo, createResource, createSignal, Match, Show, Switch } from "solid-js";
import { DirectionNote } from "@/components/reviewing/hidden-marks";
import { diffLines, type LineDiff, rowMixes } from "@/lib/diff/lines";
import { createPages, MarkedNote } from "./MarkedNote";

/**
 * The conflict card's two versions side by side as one diff, so choosing
 * between them is not blind: text only in yours struck out, text only in
 * theirs underlined.
 */
export function ConflictCompare(props: {
  readonly versions: () => Promise<{ mine: string; theirs: string }>;
}) {
  const [texts] = createResource(() => props.versions());
  const diff = createMemo(() => {
    // Only once read: reading it sooner takes the whole page away until then.
    const t = texts.state === "ready" ? texts() : undefined;
    return t ? diffLines(t.mine, t.theirs) : null;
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
        <Match when={diff()?.hunks === 0}>
          <p class="m-0 text-caption text-fg-tertiary">
            {diff()?.lineEndings
              ? "Only line endings differ."
              : "The two versions have the same text."}
          </p>
        </Match>
        <Match when={diff()} keyed>
          {(d) => <Compared diff={d} />}
        </Match>
      </Switch>
    </section>
  );
}

function Compared(props: { readonly diff: LineDiff }) {
  const pages = createPages(() => props.diff);
  const [saved, setSaved] = createSignal(false);
  const mixed = createMemo(() => props.diff.sections.some((s) => s.rows.some(rowMixes)));
  return (
    <>
      <Show when={mixed()}>
        <DirectionNote pressed={saved()} onToggle={() => setSaved((on) => !on)} class="mb-2" />
      </Show>
      <MarkedNote pages={pages} hunks={props.diff.hunks} saved={saved()} />
    </>
  );
}
