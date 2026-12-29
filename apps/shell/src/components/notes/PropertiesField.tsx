import { createEffect, createSignal, Index, on, onCleanup, Show } from "solid-js";
import { FrontmatterYamlField } from "@/components/notes/FrontmatterYamlField";
import type { LinkSuggestSource } from "@/components/notes/LinkSuggest";
import { errorText } from "@/lib/api/errors";
import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";
import { IMPORT_RAW_KEY, keyError, parseValueText, valueText } from "@/lib/notes/frontmatter-yaml";
import { registerEditorFlush } from "@/lib/notes/unsaved-edits";

type Row = { readonly id: number; readonly key: string; readonly text: string };

let nextRowId = 0;

/** Keys the list keeps but does not show: an import's raw leftovers. */
const isHidden = (key: string) => key === IMPORT_RAW_KEY;

/** The rows the list shows for `frontmatter`, or `null` when a value has no
 *  text that reads back as it, so only the YAML can edit it. */
function rowsOf(frontmatter: Frontmatter): Row[] | null {
  const rows: Row[] = [];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (isHidden(key)) continue;
    const text = valueText(value);
    if (text === null) return null;
    rows.push({ id: nextRowId++, key, text });
  }
  return rows;
}

const sameValue = (a: FrontmatterValue | undefined, b: FrontmatterValue | undefined) =>
  Array.isArray(a) && Array.isArray(b)
    ? a.length === b.length && a.every((x, i) => x === b[i])
    : a === b;

/** Same keys and values, in any order: a reorder alone is not an edit. */
function sameFrontmatter(a: Frontmatter, b: Frontmatter): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => sameValue(a[k], b[k]));
}

/** The frontmatter the rows say, with the hidden keys carried over, or why
 *  it cannot be saved. */
function fromRows(
  rows: ReadonlyArray<Row>,
  carried: Frontmatter,
): { frontmatter: Frontmatter } | { error: string } {
  const out: Record<string, FrontmatterValue> = Object.create(null);
  for (const [key, value] of Object.entries(carried)) if (isHidden(key)) out[key] = value;
  const named = new Set<string>();
  for (const row of rows) {
    const key = row.key.trim();
    if (key === "" && row.text.trim() === "") continue;
    if (key === "") return { error: "A property needs a name." };
    const bad = keyError(key, { typed: true });
    if (bad) return { error: bad };
    if (named.has(key)) return { error: `There are two properties called "${key}".` };
    named.add(key);
    const parsed = parseValueText(key, row.text);
    if ("error" in parsed) return parsed;
    out[key] = parsed.value;
  }
  return { frontmatter: { ...out } };
}

const INPUT =
  "min-w-0 h-7 bg-transparent text-fg font-mono text-[12px] border border-hairline-2 rounded-sm px-[7px] transition-colors duration-fast ease-superstow focus:outline-none focus:border-hairline-1 placeholder:text-fg-tertiary";

/**
 * A note's properties as a list of name and value boxes: add one, change one,
 * remove one. Each change is saved as the box is left, or as the list goes
 * with a box still being typed in; one that cannot be saved stays on screen
 * with the reason beneath it, and keeps the list until it is fixed. "Edit as text" shows the
 * same properties as YAML, which can say anything a note holds; a value the
 * list has no text for opens there.
 */
export function PropertiesField(props: {
  frontmatter: Frontmatter;
  /** May return the save, so a failure is shown here rather than lost. */
  onChange: (next: Frontmatter) => unknown;
  /** The notes a link typed in the YAML can name. */
  links?: LinkSuggestSource;
  "data-testid"?: string;
}) {
  const listable = () => rowsOf(props.frontmatter) !== null;
  const [asText, setAsText] = createSignal(!listable());
  // What is not saved in the shown view, the YAML text or the list's rows,
  // goes with it: no switch to the other until it is fixed or saved.
  const [unsaved, setUnsaved] = createSignal(false);
  const [kept, setKept] = createSignal(false);
  function toggle() {
    if (unsaved()) {
      setKept(true);
      return;
    }
    setKept(false);
    setAsText((text) => !text);
  }
  createEffect(() => {
    if (!unsaved()) setKept(false);
  });
  // A value from elsewhere that the list cannot show: the YAML can.
  createEffect(() => {
    if (!listable()) setAsText(true);
  });

  return (
    <div class="px-3 py-[10px]">
      <Show
        when={!asText()}
        fallback={
          <FrontmatterYamlField
            frontmatter={props.frontmatter}
            onChange={props.onChange}
            links={props.links}
            onUnsaved={setUnsaved}
            data-testid={props["data-testid"]}
          />
        }
      >
        <PropertyList
          frontmatter={props.frontmatter}
          onChange={props.onChange}
          onUnsaved={setUnsaved}
        />
      </Show>
      <button
        type="button"
        class="mt-2 font-sans text-caption text-fg-tertiary underline underline-offset-2 hover:text-fg cursor-pointer bg-transparent focus-ring disabled:no-underline disabled:cursor-default disabled:hover:text-fg-tertiary"
        disabled={asText() && !listable()}
        title={asText() && !listable() ? "A value here can only be written as text." : undefined}
        onClick={toggle}
      >
        {asText() ? "Edit as a list" : "Edit as text"}
      </button>
      <Show when={kept()}>
        <p class="m-0 mt-1 font-sans text-caption text-warning" role="alert">
          {asText()
            ? "The text isn't saved yet: fix it before going back to the list."
            : "A property isn't saved yet: fix it before editing as text."}
        </p>
      </Show>
    </div>
  );
}

function PropertyList(props: {
  frontmatter: Frontmatter;
  onChange: (next: Frontmatter) => unknown;
  /** Told whether a row here is unsaved (it cannot be saved, or its save
   *  failed), so whatever would remove the list can keep it instead. */
  onUnsaved: (unsaved: boolean) => void;
}) {
  const [rows, setRows] = createSignal<Row[]>([]);
  // The rows as drawn from the note's properties or last saved, by row id: a
  // save writes only what the person changed from these, over the properties as
  // they are now, so what another device or an agent changed meanwhile stays.
  let base = new Map<number, Row>();
  // The same as last drawn. A failed save goes back to these: the properties
  // may then be without earlier saves too, so the next one says it all again.
  let drawn = base;
  function draw(fm: Frontmatter) {
    const next = rowsOf(fm) ?? [];
    drawn = new Map(next.map((row) => [row.id, row]));
    base = drawn;
    setRows(next);
  }
  draw(props.frontmatter);
  const [error, setError] = createSignal<string | null>(null);
  // While a box here has focus, the rows are the person's: a save landing
  // does not redraw them under the caret.
  const [editing, setEditing] = createSignal(false);
  let list: HTMLDivElement | undefined;
  createEffect(() => props.onUnsaved(error() !== null));

  createEffect(
    on(
      () => props.frontmatter,
      (fm) => {
        if (editing() || error() !== null) return;
        draw(fm);
      },
      { defer: true },
    ),
  );

  /** The properties as they are now, with the person's changes to the rows
   *  in `base` (`said` is what all the rows say) laid over them. */
  function overlaid(next: ReadonlyArray<Row>, said: Frontmatter): Frontmatter {
    const changed = (row: Row, was: Row | undefined) =>
      was === undefined || row.key.trim() !== was.key || row.text !== was.text;
    const out: Record<string, FrontmatterValue> = { ...props.frontmatter };
    const kept = new Map(next.map((row) => [row.id, row]));
    for (const [id, was] of base) {
      const row = kept.get(id);
      if (row === undefined || changed(row, was)) delete out[was.key];
    }
    for (const row of next) {
      const key = row.key.trim();
      const value = said[key];
      if (key !== "" && value !== undefined && changed(row, base.get(row.id))) out[key] = value;
    }
    return { ...out };
  }

  /** Save `next`, returning the save while it is on its way. */
  function save(next: Row[]): Promise<void> | undefined {
    const built = fromRows(next, props.frontmatter);
    if ("error" in built) {
      setError(built.error);
      return undefined;
    }
    setError(null);
    const frontmatter = overlaid(next, built.frontmatter);
    const before = base;
    // From here, not once it lands: the properties show it at once, and an edit
    // made while it is on its way is a change from it.
    base = new Map(next.map((row) => [row.id, { ...row, key: row.key.trim() }]));
    if (sameFrontmatter(frontmatter, props.frontmatter)) return undefined;
    const saving = props.onChange(frontmatter);
    if (!(saving instanceof Promise)) return undefined;
    return saving.then(
      () => {},
      (e: unknown) => {
        // With any row it was to remove, which may not be among those drawn.
        const gone = [...before].filter(([id]) => !next.some((row) => row.id === id));
        base = new Map([...gone, ...drawn]);
        // The store has reverted by now; put the person's rows back with why.
        setRows(next);
        setError(`Couldn't save: ${errorText(e, "the server refused it.")}`);
      },
    );
  }

  // Gone with the caret still in a box (a shortcut, the palette, a lock):
  // the box was never left, so save what it holds now. A lock waits for that
  // save before the key goes, as it does for the note's text.
  // Sent once: the lock then takes the list away, and a second save after
  // the key has gone would fail.
  onCleanup(
    registerEditorFlush(() => {
      if (!editing()) return undefined;
      setEditing(false);
      return save(rows());
    }),
  );
  onCleanup(() => {
    if (editing()) void save(rows());
  });

  const update = (id: number, change: Partial<Pick<Row, "key" | "text">>) =>
    setRows((all) => all.map((row) => (row.id === id ? { ...row, ...change } : row)));

  function remove(id: number) {
    const next = rows().filter((row) => row.id !== id);
    setRows(next);
    save(next);
  }

  function add() {
    setRows((all) => [...all, { id: nextRowId++, key: "", text: "" }]);
    list?.querySelector<HTMLInputElement>("[data-row]:last-of-type input")?.focus();
  }

  return (
    <div
      ref={list}
      data-testid="properties-list"
      onFocusIn={() => setEditing(true)}
      onFocusOut={(e) => {
        if (e.relatedTarget instanceof Node && list?.contains(e.relatedTarget)) return;
        setEditing(false);
        // Left with nothing pending: show the note's own properties again,
        // dropping a blank row. A save still on its way redraws them as it lands.
        const built = fromRows(rows(), props.frontmatter);
        if ("frontmatter" in built && sameFrontmatter(built.frontmatter, props.frontmatter)) {
          draw(props.frontmatter);
        }
      }}
    >
      <Show when={rows().length === 0}>
        <p class="m-0 mb-1 font-sans text-caption text-fg-tertiary">No properties yet.</p>
      </Show>
      {/* By position, not by row: typing replaces a row's value, and a list
          keyed by row would make its boxes anew, dropping the caret. */}
      <Index each={rows()}>
        {(row, i) => {
          const name = () => row().key.trim() || "new property";
          return (
            <div data-row class="flex items-center gap-1 mb-1">
              <input
                class={`${INPUT} w-[38%] shrink-0`}
                aria-label={`Property name ${i + 1}`}
                placeholder="name"
                spellcheck={false}
                value={row().key}
                onInput={(e) => update(row().id, { key: e.currentTarget.value })}
                onChange={() => save(rows())}
              />
              <input
                class={`${INPUT} flex-1`}
                aria-label={`Value of ${name()}`}
                placeholder="value"
                spellcheck={false}
                value={row().text}
                onInput={(e) => update(row().id, { text: e.currentTarget.value })}
                onChange={() => save(rows())}
              />
              <button
                type="button"
                class="inline-flex items-center justify-center w-6 h-6 shrink-0 rounded-sm text-fg-tertiary hover:text-fg hover-surface cursor-pointer bg-transparent focus-ring"
                aria-label={`Remove ${name()}`}
                title="Remove"
                onClick={() => remove(row().id)}
              >
                <span aria-hidden="true" class="i-iconoir-xmark icon-xs" />
              </button>
            </div>
          );
        }}
      </Index>
      <Show when={error()}>
        {(message) => (
          <p class="m-0 mb-1 font-sans text-caption text-warning" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <button
        type="button"
        class="inline-flex items-center gap-1 h-7 px-1 rounded-sm font-sans text-caption text-fg-secondary hover:text-fg hover-surface cursor-pointer bg-transparent focus-ring"
        onClick={add}
      >
        <span aria-hidden="true" class="i-iconoir-plus icon-xs" />
        Add property
      </button>
      <p class="m-0 mt-1 font-sans text-caption text-fg-tertiary">
        A list goes in brackets: <code class="font-mono">[one, two]</code>.
        <Show when={Object.keys(props.frontmatter).some(isHidden)}>
          {" "}
          Imported properties the app can't show here are kept, and come back when you export.
        </Show>
      </p>
    </div>
  );
}
