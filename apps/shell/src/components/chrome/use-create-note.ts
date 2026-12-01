import { useNavigate } from "@solidjs/router";
import { createRoot, createSignal } from "solid-js";
import { createToastStack, type ToastStackController } from "@/components/primitives/Toast";
import type { NoteMetadata } from "@/lib/api/types";
import { createEmptyNote } from "@/lib/notes/create-note";
import { noteHref } from "@/lib/routes";
import { transport } from "@/lib/transport";

/**
 * Where a note that could not be made is said, when the caller does not say
 * it itself: the app's toasts, from a surface that outlives the caller. The
 * palette closes before its command runs, so its own surface would be gone.
 */
let failures: ToastStackController | undefined;
const failureToasts = () => {
  failures ??= createRoot(() => createToastStack());
  return failures;
};

/**
 * Make an empty note and open it: the explorer, the top bar and the palette
 * all make one this way. One at a time: a second ask while one is being made
 * does nothing. `onStart` runs as a note starts being made, and `onError`
 * replaces the toast that otherwise says it could not be.
 */
export function useCreateNote(
  opts: { readonly onStart?: () => void; readonly onError?: (err: unknown) => void } = {},
) {
  const navigate = useNavigate();
  const [creating, setCreating] = createSignal(false);

  /** A note in `folderPath`, or at the top level, named clear of `liveNotes`. */
  async function createNote(
    folderPath: string | null = null,
    liveNotes: ReadonlyArray<NoteMetadata> = [],
  ) {
    if (creating()) return;
    if (!transport.isUnlocked()) return;
    setCreating(true);
    opts.onStart?.();
    try {
      navigate(noteHref(await createEmptyNote(folderPath, liveNotes)));
    } catch (err) {
      if (opts.onError) opts.onError(err);
      else failureToasts().push({ message: "Couldn't create note.", tone: "danger" });
    } finally {
      setCreating(false);
    }
  }

  return { creating, createNote };
}
