import { createSignal } from "solid-js";

/**
 * Single toast descriptor. The id is opaque to the renderer: callers
 * use it to dismiss or replace specific toasts (e.g., the undo flow
 * dismisses its own toast when the user clicks Undo, while the
 * auto-timer handles the no-action case).
 */
export type ToastItem = {
  readonly id: string;
  readonly message: string;
  /**
   * Optional inline action. Renders as a button next to the message
   * (e.g. "Undo"). The action runs and then the toast is removed.
   */
  readonly action?: {
    readonly label: string;
    readonly onAct: () => void;
    /**
     * Why the action will no longer work, or null while it does. Read
     * reactively: once it gives a reason, the action goes and the reason is
     * said after the message.
     */
    readonly lapsed?: () => string | null;
  };
  /** Auto-dismiss timeout in ms. Default 5000. Use Infinity to pin. */
  readonly durationMs?: number;
  /** Visual tone. Default "info". Each tone selects an icon and accent colour. */
  readonly tone?: "info" | "success" | "warning" | "danger";
};

/**
 * Every toast the app shows, in the order they came, each tagged with the
 * surface that pushed it. Module-level, so it needs no provider and no
 * resource: one store for the whole app, shown by the one `ToastHost`.
 *
 * Two surfaces may push the same id, so the stack shows each toast as `shown`,
 * a copy whose id is this entry's own key: the stack's dismissals (the X, the
 * timer, after an action) then take exactly the toast they belong to.
 */
type Surface = {
  /** App-wide notices (a new version waiting) outlive a session; the rest do not. */
  readonly app: boolean;
  /** How many sessions had ended when the surface was made. */
  readonly session: number;
};

type Entry = {
  readonly surface: Surface;
  readonly toast: ToastItem;
  readonly shown: ToastItem;
};

const [entries, setEntries] = createSignal<ReadonlyArray<Entry>>([]);

/** What the stack shows: each entry's `shown` copy, in the order they came. */
export const shownToasts = (): ReadonlyArray<ToastItem> => entries().map((e) => e.shown);

/** Take one toast from the stack, by its `shown` id. */
export function dismissShown(key: string): void {
  setEntries((prev) => prev.filter((e) => e.shown.id !== key));
}

/** How many sessions have ended: each end drops the toasts made in them. */
let sessionsEnded = 0;

/**
 * The session has ended (a lock, a sign-out): its toasts go now, and a surface
 * made in it shows nothing more. They name notes, and an Undo cannot work on
 * a locked vault. App-wide notices stay.
 */
export function dropSessionToasts(): void {
  sessionsEnded += 1;
  setEntries((prev) => prev.filter((e) => e.surface.app));
}

/**
 * A surface's hold on the app's toasts: what it pushes shows in the app's one
 * stack. A toast stays for its own time, or until it is closed, whichever page
 * the person goes to: an Undo offered on the queue still works from the note
 * they open next. Only the end of the session takes it early (see
 * `dropSessionToasts`). `toasts` and `dismiss` see this surface's only.
 */
export type ToastStackController = {
  readonly toasts: () => ReadonlyArray<ToastItem>;
  readonly push: (toast: Omit<ToastItem, "id"> & { id?: string }) => string;
  readonly dismiss: (id: string) => void;
};

export function createToastStack(opts: { readonly app?: boolean } = {}): ToastStackController {
  const surface: Surface = { app: opts.app ?? false, session: sessionsEnded };
  // Read on demand only: no surface renders its own list any more.
  const toasts = () =>
    entries()
      .filter((e) => e.surface === surface)
      .map((e) => e.toast);

  function push(input: Omit<ToastItem, "id"> & { id?: string }): string {
    const id = input.id ?? crypto.randomUUID();
    const toast: ToastItem = { ...input, id };
    const shown: ToastItem = { ...input, id: crypto.randomUUID() };
    // An action that settles after its session ended says nothing: the vault
    // it acted on is locked.
    if (surface.app || surface.session === sessionsEnded) {
      setEntries((prev) => [...prev, { surface, toast, shown }]);
    }
    return id;
  }

  function dismiss(id: string) {
    setEntries((prev) => prev.filter((e) => e.surface !== surface || e.toast.id !== id));
  }

  return { toasts, push, dismiss };
}
