import { For } from "solid-js";

/**
 * The indentation rail for a tree row: one cell per ancestor level, each a
 * full-height spacer with a left hairline so the cells read as VS Code-style
 * vertical guide lines down the nesting. `depth` is the row's nesting level
 * (0 = top level, no guides). Decorative.
 */
export function TreeIndent(props: { depth: number }) {
  return (
    <For each={Array.from({ length: Math.max(0, props.depth) })}>
      {() => (
        <span class="shrink-0 w-3 self-stretch border-l border-hairline-2" aria-hidden="true" />
      )}
    </For>
  );
}
