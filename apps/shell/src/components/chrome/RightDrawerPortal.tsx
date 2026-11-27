import { type JSX, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";

/**
 * Render a surface's pane into the shell's frontmatter column. The pane is
 * portalled rather than rendered by the shell so it stays in the surface's
 * reactive scope (its note, its save handlers); the shell owns showing and
 * hiding the column. Outside a workspace shell it renders nothing.
 *
 * A portal wraps what it renders in a `<div>` of its own. That box would sit
 * between the column and the pane and size to the pane's content, so the
 * pane's `h-full` would stop under its last field and leave the rest of the
 * column a different colour. `display: contents` takes the wrapper out of
 * layout, so the pane is laid out as the column's own child and fills it.
 */
export function RightDrawerPortal(props: { children: JSX.Element }) {
  const ui = useWorkspaceUi();
  return (
    <Show when={ui?.rightDrawerMount()}>
      {(mount) => (
        <Portal mount={mount()} ref={(wrapper) => wrapper.style.setProperty("display", "contents")}>
          {props.children}
        </Portal>
      )}
    </Show>
  );
}
