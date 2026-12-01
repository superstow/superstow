import { useLocation } from "@solidjs/router";
import { type Accessor, createMemo } from "solid-js";

/**
 * The app's fixed destinations, named so no surface hard-codes a bare `"/"`.
 *
 * `/` used to be the workspace; it is now the public site. A signed-in surface
 * that means "go home" wants {@link WORKSPACE_HOME}; only leaving the app (sign
 * out, account deleted) wants {@link SITE_HOME}.
 */

/** The workspace's landing surface, for a signed-in user with nothing open. */
export const WORKSPACE_HOME = "/welcome";

/** The public site's front page, for someone who has left the app. */
export const SITE_HOME = "/";

/** The address that opens the note `noteId`. */
export function noteHref(noteId: string): string {
  return `/notes/${noteId}`;
}

/** The search parameter that opens a note's history beside it. */
export const HISTORY_PARAM = "history";

/** The address that opens the note `noteId` with its history beside it. */
export function noteHistoryHref(noteId: string): string {
  return `${noteHref(noteId)}?${HISTORY_PARAM}=1`;
}

const NOTE_ROUTE = /^\/notes\/([^/?#]+)/;

/** The id of the note an address opens, or null when it opens none. */
export function noteIdFromPath(pathname: string): string | null {
  return NOTE_ROUTE.exec(pathname)?.[1] ?? null;
}

/** The id of the note the current route opens, or null. For a component. */
export function useActiveNoteId(): Accessor<string | null> {
  const location = useLocation();
  return createMemo(() => noteIdFromPath(location.pathname));
}
