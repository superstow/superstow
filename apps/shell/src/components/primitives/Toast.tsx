import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Portal } from "solid-js/web";
import { claimToastRoom } from "@/lib/ui/toast-room";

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
 * lifecycle via the toasts prop + onDismiss callback. The hook below
 * (`createToastStack`) is the typical entry point.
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

/**
 * Claim the room the stack takes, from its top edge to the screen's bottom,
 * for as long as it shows, so the page can keep its own controls out from
 * under it (see `lib/ui/toast-room`). Tracks the stack as toasts come and go.
 */
function leaveRoomFor(stack: HTMLElement) {
  const claim = claimToastRoom();
  const measure = () => {
    const offset = Number.parseFloat(getComputedStyle(stack).bottom) || 0;
    claim.set(stack.getBoundingClientRect().height + offset + TOAST_ROOM_GAP_PX);
  };
  measure();
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
  observer?.observe(stack);
  onCleanup(() => {
    observer?.disconnect();
    claim.release();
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
 * Convenience hook that owns a toast list signal + the push/dismiss
 * helpers. Returns the signal and the helpers; the surface renders
 * `<ToastStack>` against the signal.
 */
export type ToastStackController = {
  readonly toasts: () => ReadonlyArray<ToastItem>;
  readonly push: (toast: Omit<ToastItem, "id"> & { id?: string }) => string;
  readonly dismiss: (id: string) => void;
};

export function createToastStack(): ToastStackController {
  const [toasts, setToasts] = createSignal<ReadonlyArray<ToastItem>>([]);

  function push(input: Omit<ToastItem, "id"> & { id?: string }): string {
    const id = input.id ?? crypto.randomUUID();
    const next: ToastItem = { ...input, id };
    setToasts((prev) => [...prev, next]);
    return id;
  }

  function dismiss(id: string) {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }

  // Best-effort cleanup if the controller's owner unmounts mid-toast.
  // Solid signals are inert after disposal but emptying the list lets
  // any portaled DOM be reaped on the next paint.
  onCleanup(() => setToasts([]));

  return { toasts, push, dismiss };
}
