import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";

/**
 * Single toast descriptor. The id is opaque to the renderer — callers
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
  };
  /** Auto-dismiss timeout in ms. Default 5000. Use Infinity to pin. */
  readonly durationMs?: number;
  /** Visual tone. Default "info". Each tone selects an icon and accent colour. */
  readonly tone?: "info" | "success" | "warning" | "danger";
};

const TONE_ICON: Record<NonNullable<ToastItem["tone"]>, string> = {
  info: "i-iconoir-info-circle",
  success: "i-iconoir-check",
  warning: "i-iconoir-warning-triangle",
  danger: "i-iconoir-xmark-circle",
};

const TONE_ICON_COLOR: Record<NonNullable<ToastItem["tone"]>, string> = {
  info: "text-accent-ink",
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
};

type Props = {
  toasts: ReadonlyArray<ToastItem>;
  onDismiss: (id: string) => void;
};

/**
 * Stack of transient notifications. Portalled to <body> so it sits
 * above any chrome and isn't clipped by ancestor overflow. Stacks
 * bottom-up; visually consistent across surfaces (account, reviewing,
 * etc.) because the same component owns the layout. While it shows it
 * claims the room it covers, so the page can leave that room free.
 *
 * The container holds zero or more `ToastItem`s; callers control the
 * lifecycle via the toasts prop + onDismiss callback. The app shows one,
 * `ToastHost`, against the store every surface pushes to through
 * `createToastStack` (below).
 */
export function ToastStack(props: Props) {
  return (
    <Show when={props.toasts.length > 0}>
      <Portal>
        <section
          ref={(el) => onMount(() => leaveRoomFor(el))}
          class="fixed bottom-6 right-6 z-toast flex flex-col gap-2 max-w-sm"
          aria-label="Notifications"
          data-testid="toast-stack"
        >
          <For each={props.toasts}>
            {(toast) => <ToastView toast={toast} onDismiss={() => props.onDismiss(toast.id)} />}
          </For>
        </section>
      </Portal>
    </Show>
  );
}

/** Space between a toast and whatever the page puts above it. */
const TOAST_ROOM_GAP_PX = 8;

/** Where the room the stack takes is published, on the root element. */
const TOAST_ROOM_PROPERTY = "--toast-room";

/**
 * Claim the room the stack takes, from its top edge to the screen's bottom,
 * for as long as it shows, so the page can keep its own controls out from
 * under it. Published as `--toast-room` on the root element and removed, not
 * zeroed, when the stack goes: every reader falls back to `0px`, and an unset
 * property leaves the root's inline style as it was. Tracks the stack as
 * toasts come and go.
 */
function leaveRoomFor(stack: HTMLElement) {
  const root = document.documentElement.style;
  const measure = () => {
    const offset = Number.parseFloat(getComputedStyle(stack).bottom) || 0;
    const room = stack.getBoundingClientRect().height + offset + TOAST_ROOM_GAP_PX;
    if (room > 0) root.setProperty(TOAST_ROOM_PROPERTY, `${Math.ceil(room)}px`);
    else root.removeProperty(TOAST_ROOM_PROPERTY);
  };
  measure();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
  observer?.observe(stack);
  onCleanup(() => {
    observer?.disconnect();
    root.removeProperty(TOAST_ROOM_PROPERTY);
  });
}

type ViewProps = {
  toast: ToastItem;
  onDismiss: () => void;
};

function ToastView(props: ViewProps) {
  const durationMs = () => props.toast.durationMs ?? 5000;
  const [remaining, setRemaining] = createSignal(durationMs());
  let intervalId: ReturnType<typeof setInterval> | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const startedAt = Date.now();

  function clearTimers() {
    if (intervalId) clearInterval(intervalId);
    if (timeoutId) clearTimeout(timeoutId);
    intervalId = null;
    timeoutId = null;
  }

  // Background tabs throttle both `setInterval` and `setTimeout` (usually
  // to ~1Hz). Result: a 10-second undo window can stretch to many tens of
  // seconds while the tab is inactive. Acceptable for the triage UX —
  // a backgrounded user isn't actively triaging — and aligns with how
  // browser notifications behave in the same conditions.
  onMount(() => {
    if (durationMs() === Infinity) return;
    timeoutId = setTimeout(() => props.onDismiss(), durationMs());
    intervalId = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      setRemaining(Math.max(0, durationMs() - elapsed));
    }, 100);
  });

  onCleanup(clearTimers);

  function onActClick() {
    clearTimers();
    props.toast.action?.onAct();
    props.onDismiss();
  }

  const tone = () => props.toast.tone ?? "info";
  const countdownSec = () => Math.ceil(remaining() / 1000);

  return (
    <div
      class="w-[320px] flex items-start gap-[10px] bg-surface-raised border border-hairline-1 rounded-md shadow-popover px-[14px] py-3 font-sans"
      data-tone={tone()}
      data-testid="toast"
      role="status"
      aria-live="polite"
    >
      <span
        aria-hidden="true"
        class={`${TONE_ICON[tone()]} ${TONE_ICON_COLOR[tone()]} w-4 h-4 shrink-0 mt-px`}
      />
      <span class="flex-1 text-caption text-fg leading-snug">{props.toast.message}</span>
      <Show when={props.toast.action && durationMs() !== Infinity}>
        <span class="font-mono text-caption text-fg-tertiary tabular-nums">{countdownSec()}s</span>
      </Show>
      <Show when={props.toast.action}>
        {(action) => (
          <button
            type="button"
            class="font-sans text-caption text-accent-ink hover:underline cursor-pointer focus-ring rounded-sm px-1"
            onClick={onActClick}
          >
            {action().label}
          </button>
        )}
      </Show>
      <button
        type="button"
        class="font-sans text-caption text-fg-tertiary hover:text-fg cursor-pointer focus-ring rounded-sm px-1"
        aria-label="Dismiss"
        onClick={props.onDismiss}
      >
        <span aria-hidden="true" class="i-iconoir-xmark icon-sm inline-block" />
      </button>
    </div>
  );
}

/**
 * Every toast the app shows, in the order they came, each tagged with the
 * surface that pushed it. Module-level, so it needs no provider and no
 * resource: one store for the whole app, shown by the one `ToastHost`.
 *
 * Two surfaces may push the same id, so the stack shows each toast as `shown`,
 * a copy whose id is this entry's own key: the stack's dismissals (the X, the
 * timer, after an action) then take exactly the toast they belong to.
 */
type Entry = {
  readonly surface: symbol;
  readonly toast: ToastItem;
  readonly shown: ToastItem;
};

const [entries, setEntries] = createSignal<ReadonlyArray<Entry>>([]);

/**
 * The app's one toast stack, at its root. Every surface's toasts show here,
 * stacked in the order they came.
 */
export function ToastHost() {
  const toasts = createMemo(() => entries().map((e) => e.shown));
  return (
    <ToastStack
      toasts={toasts()}
      onDismiss={(key) => setEntries((prev) => prev.filter((e) => e.shown.id !== key))}
    />
  );
}

/**
 * A surface's hold on the app's toasts: what it pushes shows in the app's one
 * stack, and goes when the surface does (its owner is disposed), so a screen's
 * toasts do not outlive it. `toasts` and `dismiss` see this surface's only.
 */
export type ToastStackController = {
  readonly toasts: () => ReadonlyArray<ToastItem>;
  readonly push: (toast: Omit<ToastItem, "id"> & { id?: string }) => string;
  readonly dismiss: (id: string) => void;
};

export function createToastStack(): ToastStackController {
  const surface = Symbol("toast-surface");
  // Read on demand only: no surface renders its own list any more.
  const toasts = () =>
    entries()
      .filter((e) => e.surface === surface)
      .map((e) => e.toast);

  // Once the surface has gone, what it pushes shows nowhere: an action that
  // settles after its screen has closed must not toast (or offer its Undo) on
  // the next one.
  let gone = false;

  function push(input: Omit<ToastItem, "id"> & { id?: string }): string {
    const id = input.id ?? crypto.randomUUID();
    const toast: ToastItem = { ...input, id };
    const shown: ToastItem = { ...input, id: crypto.randomUUID() };
    if (!gone) setEntries((prev) => [...prev, { surface, toast, shown }]);
    return id;
  }

  onCleanup(() => {
    gone = true;
    setEntries((prev) => prev.filter((e) => e.surface !== surface));
  });

  function dismiss(id: string) {
    setEntries((prev) => prev.filter((e) => e.surface !== surface || e.toast.id !== id));
  }

  return { toasts, push, dismiss };
}
