import { For } from "solid-js";

/**
 * The indentation for a tree row: one 12px cell per ancestor level, so a
 * child's icon sits just in from its parent's. `depth` is the row's nesting
 * level (0 = top level, no indent). Decorative.
 */
export function TreeIndent(props: { depth: number }) {
  return (
    <For each={Array.from({ length: Math.max(0, props.depth) })}>
      {() => <span class="shrink-0 w-3" aria-hidden="true" />}
    </For>
  );
}
