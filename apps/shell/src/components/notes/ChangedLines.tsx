import { createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { DirectionNote } from "@/components/reviewing/hidden-marks";
import { type ChangedBlock, type DiffRow, rowMixes } from "@/lib/diff/lines";
import { MarkedRow } from "./MarkedRow";

/** The most of a proposal a card draws, in lines and in characters: far past
 *  what its box shows at once, and quick however large the proposal is. */
const CARD_ROWS = 200;
const CARD_CHARS = 20_000;
/** The same for one line. */
const CARD_LINE = 5000;

type Start = {
  readonly blocks: ReadonlyArray<ChangedBlock>;
  /** There is more in `blocks` than this, or in one of its lines. */
  readonly cut: boolean;
};

const lengthOf = (row: DiffRow) =>
  Math.max(row.text.length, row.kind === "edited" ? row.removed.length : 0);

/** As much of the start of a proposal's changes as a card draws. */
export function cardStart(blocks: ReadonlyArray<ChangedBlock>): Start {
  let rows = CARD_ROWS;
  let chars = CARD_CHARS;
  let cut = false;
  // `share` keeps the lines there now from leaving no room for the agent's.
  const take = (from: ReadonlyArray<DiffRow>, share: number) => {
    let [lines, room] = [Math.ceil(rows * share), chars * share];
    const out: DiffRow[] = [];
    for (const row of from) {
      if (lines <= 0 || room <= 0) break;
      out.push(row);
      const size = lengthOf(row);
      if (size > CARD_LINE) cut = true;
      const used = Math.min(size, CARD_LINE);
      lines--;
      room -= used;
      rows--;
      chars -= used;
    }
    if (out.length < from.length) cut = true;
    return out;
  };
  const out: ChangedBlock[] = [];
  for (const block of blocks) {
    if (rows <= 0 || chars <= 0) break;
    const removed = take(block.removed, block.added.length > 0 ? 0.5 : 1);
    out.push({ removed, added: take(block.added, 1) });
  }
  return { blocks: out, cut: cut || out.length < blocks.length };
}

/**
 * What a proposal changes, place by place, with each side apart: the note's
 * lines there now under "Yours", then the agent's under "Agent's", the changed
 * words marked within each (struck out on yours, underlined on the agent's).
 * The marks are the review queue's; the sides stay apart here, where whose
 * words are whose is the question.
 *
 * `limit` shows only the first places, and says how many more there are. Only
 * the start of a large proposal is drawn (see `cardStart`).
 */
export function ChangedLines(props: {
  readonly blocks: ReadonlyArray<ChangedBlock>;
  readonly limit?: number;
}) {
  const shown = createMemo(() =>
    props.limit === undefined ? props.blocks : props.blocks.slice(0, props.limit),
  );
  const start = createMemo(() => cardStart(shown()));
  const more = () => props.blocks.length - start().blocks.length;
  const [saved, setSaved] = createSignal(false);
  const mixed = createMemo(() =>
    start().blocks.some((block) => block.removed.some(rowMixes) || block.added.some(rowMixes)),
  );
  return (
    <div class="changed-lines">
      <Show when={mixed()}>
        <DirectionNote pressed={saved()} onToggle={() => setSaved((on) => !on)} />
      </Show>
      <For each={start().blocks}>
        {(block) => (
          <div class="changed-lines__block">
            <Side label="Yours" side="before" rows={block.removed} saved={saved()} />
            <Side label="Agent's" side="after" rows={block.added} saved={saved()} />
          </div>
        )}
      </For>
      <Show when={props.limit !== undefined && (more() > 0 || start().cut)}>
        <p class="changed-lines__more">
          {more() > 0
            ? `${more()} more ${more() === 1 ? "change" : "changes"}. Open it to see them all.`
            : "There is more than fits here. Open it to see it all."}
        </p>
      </Show>
    </div>
  );
}

function Side(props: {
  readonly label: string;
  readonly side: "before" | "after";
  readonly rows: ReadonlyArray<DiffRow>;
  readonly saved: boolean;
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
              <MarkedRow row={row} side={props.side} saved={props.saved} most={CARD_LINE} />
            )}
          </For>
        </div>
      </div>
    </Show>
  );
}
