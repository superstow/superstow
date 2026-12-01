import { useNavigate } from "@solidjs/router";
import { createRoot, createSignal } from "solid-js";
import { createToastStack, type ToastStackController } from "@/components/primitives/Toast";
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

/**
 * The palette closes before its command runs, so a toast from its own surface
 * would go with it. Its failures are said from a surface of their own instead.
 */
let lingering: { readonly toasts: ToastStackController; readonly dispose: () => void } | undefined;

/** Say a note could not be made, for a caller that has already gone. */
export function sayNoteNotCreated(): void {
  lingering ??= createRoot((dispose) => ({ toasts: createToastStack(), dispose }));
  lingering.toasts.push(NOT_CREATED);
}

/** Take down what `sayNoteNotCreated` showed, as a test's cleanup does a component's. */
export function _resetNoteNotCreatedForTests(): void {
  lingering?.dispose();
  lingering = undefined;
}
