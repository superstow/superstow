import { useNavigate } from "@solidjs/router";
import { createSignal } from "solid-js";
import { createToastStack } from "@/components/primitives/Toast";
import type { NoteMetadata } from "@/lib/api/types";
import { createEmptyNote } from "@/lib/notes/create-note";
import { noteHref } from "@/lib/routes";

const NOT_CREATED = { message: "Couldn't create note.", tone: "danger" } as const;

/**
 * Make an empty note and open it: the explorer, the top bar and the palette
 * all make one this way. One at a time: a second ask while one is being made
 * does nothing. `onStart` runs as a note starts being made. A note that could
 * not be made is said by `onError`, or else in a toast that goes when the
 * caller does.
 */
export function useCreateNote(
  opts: { readonly onStart?: () => void; readonly onError?: (err: unknown) => void } = {},
) {
  const navigate = useNavigate();
  const toasts = opts.onError ? undefined : createToastStack();
  const [creating, setCreating] = createSignal(false);

  /** A note in `folderPath`, or at the top level, named clear of `liveNotes`. */
  async function createNote(
    folderPath: string | null = null,
    liveNotes: ReadonlyArray<NoteMetadata> = [],
  ) {
    if (creating()) return;
    setCreating(true);
    opts.onStart?.();
    try {
      navigate(noteHref(await createEmptyNote(folderPath, liveNotes)));
    } catch (err) {
      if (opts.onError) opts.onError(err);
      else toasts?.push(NOT_CREATED);
    } finally {
      setCreating(false);
    }
  }

  return { creating, createNote };
}
