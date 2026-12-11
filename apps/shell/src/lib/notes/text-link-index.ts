import { createSignal } from "solid-js";
import { type TextLink, textLinks } from "@/lib/notes/text-links";
import { transport } from "@/lib/transport";

/**
 * The links written in every note's text, for backlinks. Read from the
 * bodies search decrypts (`transport.notes.textsForLinks`), held in memory
 * only, and dropped on lock: no index is stored anywhere. Refreshed when the
 * notes change; a body that has not changed is not parsed again.
 */

export type TextLinksState = {
  /** `loading`: the first read has not finished, so the links are not known
   *  yet. `failed`: it could not be read. */
  readonly status: "idle" | "loading" | "ready" | "failed";
  /** Each note's text links, by note id; a note with none is left out. */
  readonly links: ReadonlyMap<string, ReadonlyArray<TextLink>>;
  /** False when some notes' text could not be fetched. */
  readonly complete: boolean;
};

const EMPTY: TextLinksState = { status: "idle", links: new Map(), complete: true };

const [state, setState] = createSignal<TextLinksState>(EMPTY);

/** Each body last parsed, with its links, so an unchanged one is reused. */
let parsed = new Map<string, { readonly body: string; readonly links: ReadonlyArray<TextLink> }>();
/** Bumped on reset, so a read that lands after a lock is dropped. */
let session = 0;
/** The read under way, if one is. */
let running: Promise<boolean> | null = null;
let again = false;
/** The notes the newest refresh asked for. */
let wanted: ReadonlyArray<string> = [];

/** The links in notes' text, as last read. */
export function textLinksState(): TextLinksState {
  return state();
}

/** Read the text of `noteIds` (the live notes) again. One read at a time: a
 *  call during one runs another after it, so changes made meanwhile are not
 *  missed. Settles, never rejecting, once the read that covers this call is
 *  done: true when it landed in `textLinksState`, false when it failed or the
 *  vault was locked meanwhile, so the state may be older than this call. */
export function refreshTextLinks(noteIds: ReadonlyArray<string>): Promise<boolean> {
  wanted = noteIds;
  if (running) {
    again = true;
    return running;
  }
  const mine = session;
  if (state().status !== "ready") setState((s) => ({ ...s, status: "loading" }));
  // Started on a later tick, so its `finally` never runs before `running` is set.
  running = Promise.resolve().then(async () => {
    try {
      do {
        again = false;
        const { bodies, complete } = await transport.notes.textsForLinks(wanted);
        if (mine !== session) return false;
        const next = new Map<string, { body: string; links: ReadonlyArray<TextLink> }>();
        const links = new Map<string, ReadonlyArray<TextLink>>();
        for (const [noteId, body] of bodies) {
          const was = parsed.get(noteId);
          const found = was?.body === body ? was.links : textLinks(body);
          next.set(noteId, { body, links: found });
          if (found.length > 0) links.set(noteId, found);
        }
        parsed = next;
        setState({ status: "ready", links, complete });
      } while (again && mine === session);
      return mine === session;
    } catch {
      if (mine === session && state().status !== "ready") {
        setState((s) => ({ ...s, status: "failed" }));
      }
      return false;
    } finally {
      if (mine === session) running = null;
    }
  });
  return running;
}

/** Forget every note's text links: the vault was locked. */
export function resetTextLinks(): void {
  session++;
  running = null;
  again = false;
  wanted = [];
  parsed = new Map();
  setState(EMPTY);
}
