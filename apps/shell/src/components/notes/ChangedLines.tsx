import { createMemo, createUniqueId, For, Show } from "solid-js";
import type { ChangedBlock } from "@/lib/diff/lines";
import { DiffParts } from "./DiffParts";

/**
 * What a proposal changes, place by place, with each side apart: the note's
 * lines there now under "Yours", then the agent's under "Agent's", the changed
 * words marked within each (struck out on yours, underlined on the agent's).
 * Each side reads as a sentence; a word diff run together put the two
 * people's words one between the other.
 *
 * `limit` shows only the first places, and says how many more there are.
 */
export function ChangedLines(props: {
  readonly blocks: ReadonlyArray<ChangedBlock>;
  readonly limit?: number;
}) {
  const shown = createMemo(() =>
    props.limit === undefined ? props.blocks : props.blocks.slice(0, props.limit),
  );
  const more = () => props.blocks.length - shown().length;
  return (
    <div class="changed-lines">
      <For each={shown()}>
        {(block) => (
          <div class="changed-lines__block">
            <Side label="Yours" kind="removed" rows={block.removed} />
            <Side label="Agent's" kind="added" rows={block.added} />
          </div>
        )}
      </For>
      <Show when={more() > 0}>
        <p class="changed-lines__more">
          {more()} more {more() === 1 ? "change" : "changes"}. Open it to see them all.
        </p>
      </Show>
    </div>
  );
}

function Side(props: {
  readonly label: string;
  readonly kind: "removed" | "added";
  readonly rows: ChangedBlock["removed"] | ChangedBlock["added"];
}) {
  const labelId = createUniqueId();
  return (
    <Show when={props.rows.length > 0}>
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset groups form fields; this groups lines. */}
      <div class="changed-lines__side" role="group" aria-labelledby={labelId}>
        {/* Left out of a copy: it names the side, it is not the text. */}
        <span id={labelId} class="changed-lines__label select-none">
          {props.label}
        </span>
        <div class="changed-lines__lines">
          <For each={props.rows}>
            {(row) => (
              <div class="changed-lines__line">
                <Show
                  when={row.text !== ""}
                  fallback={<span class="text-fg-tertiary select-none">(empty line)</span>}
                >
                  <DiffParts parts={row.words ?? [{ kind: props.kind, text: row.text }]} />
                </Show>
              </div>
            )}
          </For>
        </div>
      </div>
    </Show>
  );
}
