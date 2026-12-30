import { For, Show } from "solid-js";
import type { Frontmatter, FrontmatterChange, FrontmatterValue } from "@/lib/api/types";
import { changedSinceRead } from "@/lib/proposals/frontmatter-changes";
import { showText } from "./hidden-marks";

/** A list item in quotes, with its quotes and backslashes escaped. Nothing
 *  else is escaped, so a control character in it still shows as a mark. */
const quoted = (item: string) => `"${item.replace(/[\\"]/g, (c) => `\\${c}`)}"`;

/** A value as one short line: lists by their items, a key not there as such.
 *  A list's text items are quoted, so one item with a comma in it does not
 *  read as two. */
function shown(present: boolean, value: FrontmatterValue | undefined): string {
  if (!present) return "not set";
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) {
    const items = value.map((item) => (typeof item === "string" ? quoted(item) : String(item)));
    return `[${items.join(", ")}]`;
  }
  return String(value);
}

/**
 * An agent's edit to a note's frontmatter, key by key, as part of what it
 * proposes: each key from its value to the agent's. Given the note's
 * frontmatter as it is now, a key the person changed after the agent read the
 * note is marked: accepting keeps the person's value there.
 */
export function FrontmatterChanges(props: {
  changes: ReadonlyArray<FrontmatterChange>;
  /** The note's frontmatter now, when known. */
  current?: Frontmatter | null;
}) {
  const before = (c: FrontmatterChange) => {
    const now = props.current;
    return now
      ? shown(Object.hasOwn(now, c.key), now[c.key])
      : shown(Object.hasOwn(c, "from"), c.from);
  };
  const moved = (c: FrontmatterChange) => !!props.current && changedSinceRead(props.current, c);
  return (
    <div class="flex flex-col gap-1" data-testid="frontmatter-changes">
      <p class="m-0 font-sans text-caption text-fg-tertiary">Properties</p>
      <ul class="m-0 p-0 list-none flex flex-col gap-1">
        <For each={props.changes}>
          {(c) => (
            <li
              class="font-mono text-caption flex flex-wrap items-baseline gap-x-2"
              data-testid="frontmatter-change"
              data-kept={moved(c) ? "true" : undefined}
            >
              <span class="min-w-0 [overflow-wrap:anywhere] text-fg">
                <bdi>{showText(c.key)}</bdi>:
              </span>
              <span
                dir="auto"
                class="min-w-0 [overflow-wrap:anywhere] text-fg-tertiary"
                classList={{ "marked-removed": !moved(c) }}
              >
                {showText(before(c))}
              </span>
              <span
                class="i-iconoir-arrow-right icon-sm self-center text-fg-tertiary"
                aria-hidden="true"
              />
              <span class="sr-only">to</span>
              <span
                dir="auto"
                class="min-w-0 [overflow-wrap:anywhere] text-fg"
                classList={{ "marked-added": !moved(c), "marked-removed": moved(c) }}
              >
                {Object.hasOwn(c, "to") ? showText(shown(true, c.to)) : "removed"}
              </span>
              <Show when={moved(c)}>
                <span class="w-full font-sans text-fg-secondary">
                  You changed this after the agent read the note, so your value is kept.
                </span>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}
