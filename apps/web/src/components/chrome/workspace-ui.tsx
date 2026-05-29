import { type Accessor, createContext, type ParentProps, useContext } from "solid-js";

/**
 * Shared chrome state for the workspace shell — the collapse state of the note
 * sidebar and the open state of the right-hand info drawer. Lifted into context
 * so the icon rail (which toggles them) and the note view (which renders the
 * drawer body) can read/write the same signals without prop-drilling through
 * the route. The provider lives in `WorkspaceShell`.
 */
export type WorkspaceUi = {
  collapsed: Accessor<boolean>;
  toggleSidebar: () => void;
  infoOpen: Accessor<boolean>;
  toggleInfo: () => void;
  setInfoOpen: (open: boolean) => void;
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
