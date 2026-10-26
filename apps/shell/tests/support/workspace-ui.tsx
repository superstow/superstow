/**
 * A WorkspaceUi like the shell's (same signal structure, no prefs persistence)
 * plus a real mount node in the document, so components that portal into the
 * right column or the top bar can be tested outside `WorkspaceShell`.
 */

import { render } from "@solidjs/testing-library";
import { createSignal, type JSX } from "solid-js";
import {
  type ExplorerActions,
  type WorkspaceUi,
  WorkspaceUiProvider,
} from "@/components/chrome/workspace-ui";

export function createWorkspaceUi(): WorkspaceUi {
  const [collapsed, setCollapsed] = createSignal(true);
  const [infoOpen, setInfoOpen] = createSignal(false);
  const [hasFrontmatter, setHasFrontmatter] = createSignal(false);
  const [rightDrawerMount] = createSignal<HTMLElement>();
  const [statusMount] = createSignal<HTMLElement>();
  const [explorerActions, setExplorerActions] = createSignal<ExplorerActions | null>(null);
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
    statusMount,
    openPalette: () => {},
    explorerActions,
    setExplorerActions,
  };
}

/** Render inside a WorkspaceUiProvider whose frontmatter and status mounts are real divs. */
export function renderWithUi(ui: WorkspaceUi, factory: () => JSX.Element) {
  const mount = document.createElement("div");
  const status = document.createElement("div");
  document.body.append(mount, status);
  return render(() => (
    <WorkspaceUiProvider
      value={{ ...ui, rightDrawerMount: () => mount, statusMount: () => status }}
    >
      {factory()}
    </WorkspaceUiProvider>
  ));
}
