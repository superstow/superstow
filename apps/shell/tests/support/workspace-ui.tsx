/**
 * A WorkspaceUi like the shell's (same signal structure, no prefs persistence)
 * plus a real mount node in the document, so components that portal into the
 * right drawer can be tested outside `WorkspaceShell`.
 */

import { render } from "@solidjs/testing-library";
import { createSignal, type JSX } from "solid-js";
import { type WorkspaceUi, WorkspaceUiProvider } from "@/components/chrome/workspace-ui";

export function createWorkspaceUi(): WorkspaceUi {
  const [collapsed, setCollapsed] = createSignal(true);
  const [infoOpen, setInfoOpen] = createSignal(false);
  const [hasFrontmatter, setHasFrontmatter] = createSignal(false);
  const [rightDrawerMount] = createSignal<HTMLElement>();
  const toggleSidebar = () => setCollapsed((c) => !c);
  const toggleInfo = () => setInfoOpen((o) => !o);
  return {
    collapsed,
    toggleSidebar,
    infoOpen,
    toggleInfo,
    setInfoOpen,
    hasFrontmatter,
    setHasFrontmatter,
    rightDrawerMount,
  };
}

/** Render inside a WorkspaceUiProvider whose right-drawer mount is a real div. */
export function renderWithUi(ui: WorkspaceUi, factory: () => JSX.Element) {
  const mount = document.createElement("div");
  document.body.appendChild(mount);
  return render(() => (
    <WorkspaceUiProvider value={{ ...ui, rightDrawerMount: () => mount }}>
      {factory()}
    </WorkspaceUiProvider>
  ));
}
