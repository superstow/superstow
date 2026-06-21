import { type Accessor, createContext, type ParentProps, useContext } from "solid-js";

/**
 * Shared chrome state for the peel shell. The explorer is the left drawer
 * (`collapsed` = tucked), the frontmatter is the right drawer (`infoOpen` =
 * peeled). Lifted into context so the explorer (which toggles), the surfaces
 * (which portal their frontmatter into `rightDrawerMount` and register
 * `hasFrontmatter`), and the spine grabbers all share the same signals. The
 * provider lives in `WorkspaceShell`.
 *
 * The legacy `collapsed`/`infoOpen` names are kept so the composer/reviewing
 * surfaces (still using the in-surface pane until spec 07) keep working.
 */
export type WorkspaceUi = {
  /** Explorer drawer tucked (true) or peeled (false). */
  collapsed: Accessor<boolean>;
  toggleSidebar: () => void;
  /** Frontmatter drawer peeled (true) or tucked (false). */
  infoOpen: Accessor<boolean>;
  toggleInfo: () => void;
  setInfoOpen: (open: boolean) => void;
  /** The shell's right-drawer mount node; surfaces `<Portal>` frontmatter here. */
  rightDrawerMount: Accessor<HTMLElement | undefined>;
  /** Whether the current surface has registered frontmatter (gates the right spine + skin peel). */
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
