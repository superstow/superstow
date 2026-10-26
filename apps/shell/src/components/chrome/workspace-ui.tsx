import { type Accessor, createContext, type ParentProps, useContext } from "solid-js";

/**
 * Shared chrome state for the workspace shell. The explorer is the left
 * column (`collapsed` = hidden), the frontmatter the right column (`infoOpen`
 * = shown). Lifted into context so the explorer, the top bar and the
 * surfaces (which portal their frontmatter into `rightDrawerMount`, their
 * save status into `statusMount`, and register `hasFrontmatter`) all share
 * the same signals. The provider lives in `WorkspaceShell`.
 */
export type WorkspaceUi = {
  /** Explorer column hidden (true) or shown (false). */
  collapsed: Accessor<boolean>;
  toggleSidebar: () => void;
  /** Frontmatter column shown (true) or hidden (false). */
  infoOpen: Accessor<boolean>;
  toggleInfo: () => void;
  setInfoOpen: (open: boolean) => void;
  /** The frontmatter column's node; surfaces `<Portal>` frontmatter here. */
  rightDrawerMount: Accessor<HTMLElement | undefined>;
  /** The top bar's status slot; the editor `<Portal>`s its save status here. */
  statusMount: Accessor<HTMLElement | undefined>;
  /** Whether the current surface has registered frontmatter (shows its toggle). */
  hasFrontmatter: Accessor<boolean>;
  setHasFrontmatter: (has: boolean) => void;
};

const WorkspaceUiContext = createContext<WorkspaceUi>();

export function WorkspaceUiProvider(props: ParentProps<{ value: WorkspaceUi }>) {
  return (
    <WorkspaceUiContext.Provider value={props.value}>{props.children}</WorkspaceUiContext.Provider>
  );
}

/**
 * Read the workspace chrome state. Returns null outside a `WorkspaceShell`
 * (e.g. on the full-page auth/landing screens) so consumers can no-op gracefully.
 */
export function useWorkspaceUi(): WorkspaceUi | null {
  return useContext(WorkspaceUiContext) ?? null;
}
