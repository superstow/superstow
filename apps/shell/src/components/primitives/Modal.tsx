import {
  createEffect,
  createUniqueId,
  type JSX,
  on,
  onCleanup,
  onMount,
  Show,
  splitProps,
} from "solid-js";
import { Portal } from "solid-js/web";
import { ModalCloseButton } from "./ModalCloseButton";

type ModalProps = {
  open: boolean;
  onClose: () => void;
  /**
   * Title text. Rendered inside `<ModalHeader>` and also wired to
   * `aria-labelledby` on the dialog root.
   */
  labelledBy?: string;
  /**
   * If false, ESC and backdrop-click do nothing. Useful for short flows
   * where dismissal must go through an explicit Close button. Default true.
   */
  dismissible?: boolean;
  /** Whether the dialog is waiting for an action, exposed to assistive tech. */
  busy?: boolean;
  children: JSX.Element;
};

const CONTROL_SELECTOR = "a[href], button, input, select, textarea, [tabindex]";

const isRadio = (control: HTMLElement): control is HTMLInputElement =>
  control instanceof HTMLInputElement && control.type === "radio";

/** Whether `control` is a stop for Tab: enabled, visible and not taken out of the order. */
function isTabStop(control: HTMLElement, controls: ReadonlyArray<HTMLElement>): boolean {
  if (control.tabIndex < 0 || control.matches(":disabled")) return false;
  if (control.checkVisibility?.({ visibilityProperty: true }) === false) return false;
  // Tab stops once in a set of radio buttons, on the one chosen.
  if (!isRadio(control) || control.checked) return true;
  return !controls.some((c) => isRadio(c) && c.name === control.name && c.checked);
}

/** The controls in `dialog` that Tab stops at, in order. */
function tabStops(dialog: HTMLElement): HTMLElement[] {
  const controls = Array.from(dialog.querySelectorAll<HTMLElement>(CONTROL_SELECTOR));
  return controls.filter((control) => isTabStop(control, controls));
}

/** Whether no other dialog is on top of `dialog`: each opens at the end of the page. */
function isTopmost(dialog: HTMLElement): boolean {
  return Array.from(document.querySelectorAll('[aria-modal="true"]')).at(-1) === dialog;
}

export function Modal(props: ModalProps) {
  return (
    <Show when={props.open}>
      <ModalInner {...props} />
    </Show>
  );
}

function ModalInner(props: ModalProps) {
  let dialogRef: HTMLDivElement | undefined;
  let closeRef: HTMLButtonElement | undefined;
  const previousActive: Element | null =
    typeof document !== "undefined" ? document.activeElement : null;

  function dismissible(): boolean {
    return props.dismissible !== false;
  }

  // A busy dialog can have no enabled controls. Keep focus on the dialog itself
  // rather than losing it when the pressed button becomes disabled, then return
  // to the normal initial control when the action settles.
  createEffect(
    on(
      () => props.busy === true,
      (busy, wasBusy) => {
        if (busy) {
          dialogRef?.focus();
          return;
        }
        if (!wasBusy || !dialogRef) return;
        const stops = tabStops(dialogRef);
        const target =
          stops.find((el) => el.hasAttribute("autofocus")) ??
          stops.find((el) => el !== closeRef) ??
          stops[0];
        target?.focus();
      },
    ),
  );

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "Escape" && dismissible()) {
      e.preventDefault();
      props.onClose();
      return;
    }
    if (e.key === "Tab" && dialogRef && isTopmost(dialogRef)) {
      const stops = tabStops(dialogRef);
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) {
        e.preventDefault();
        return;
      }
      // Step over the ends, and back in when focus is outside or on the
      // container itself (a click on plain text can focus the container).
      const active = document.activeElement;
      const outside = active === dialogRef || !dialogRef.contains(active);
      if (outside || active === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    }
  }

  // Closed by the click, not the press: a tap's click comes after its press,
  // and would land on whatever the backdrop had covered. Only when the press was
  // on the backdrop too: selecting text can end a drag out there.
  // Listened for on the backdrop itself (`on:click`): iPhone Safari may send no
  // click for a plain element that has no listener of its own.
  let pressedBackdrop = false;
  function onBackdropPointerDown(e: PointerEvent) {
    pressedBackdrop = e.target === e.currentTarget;
  }
  function onBackdropClick(e: MouseEvent) {
    if (dismissible() && pressedBackdrop && e.target === e.currentTarget) props.onClose();
  }

  // Lock background scroll while the modal is open. Snapshotting the
  // prior value (instead of unconditionally clearing) keeps stacked
  // modals safe — the outer one restores the original, the inner one
  // restores "hidden". This is best-effort on the server (no document).
  const priorBodyOverflow: string | null =
    typeof document !== "undefined" ? document.body.style.overflow : null;

  onMount(() => {
    document.addEventListener("keydown", onKeyDown);
    document.body.style.overflow = "hidden";
    // Defer to next microtask so children have mounted before we pick: the
    // control that asked for focus, else the first one that isn't Close, which
    // comes first in the DOM.
    queueMicrotask(() => {
      if (!dialogRef) return;
      const stops = tabStops(dialogRef);
      const target =
        stops.find((el) => el.hasAttribute("autofocus")) ??
        stops.find((el) => el !== closeRef) ??
        stops[0];
      target?.focus();
    });
  });

  onCleanup(() => {
    document.removeEventListener("keydown", onKeyDown);
    if (priorBodyOverflow !== null) {
      document.body.style.overflow = priorBodyOverflow;
    }
    if (previousActive instanceof HTMLElement && previousActive.isConnected) {
      previousActive.focus();
    }
  });

  return (
    <Portal>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the backdrop is no control; Close is. */}
      <div
        class="fixed inset-0 z-modal bg-black/55 backdrop-blur-[2px] flex items-center justify-center p-6"
        onPointerDown={onBackdropPointerDown}
        on:click={onBackdropClick}
        data-testid="modal-backdrop"
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={props.labelledBy}
          aria-busy={props.busy ? "true" : undefined}
          tabIndex={-1}
          data-state="open"
          class="relative bg-surface-raised border border-hairline-1 rounded-lg shadow-modal w-full max-w-md p-6 flex flex-col gap-4 focus:outline-none"
        >
          <Show when={dismissible()}>
            <ModalCloseButton ref={closeRef} onClick={() => props.onClose()} />
          </Show>
          {props.children}
        </div>
      </div>
    </Portal>
  );
}

type ModalHeaderProps = {
  id?: string;
} & JSX.HTMLAttributes<HTMLHeadingElement>;

export function ModalHeader(props: ModalHeaderProps) {
  const [local, rest] = splitProps(props, ["id", "class", "children"]);
  const fallbackId = createUniqueId();
  return (
    <h2
      id={local.id ?? fallbackId}
      class={`font-sans font-medium text-[1.25rem] text-fg m-0 ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </h2>
  );
}

type ModalBodyProps = JSX.HTMLAttributes<HTMLDivElement>;

export function ModalBody(props: ModalBodyProps) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <div
      class={`font-sans text-body text-fg-secondary flex flex-col gap-3 ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </div>
  );
}

type ModalFooterProps = JSX.HTMLAttributes<HTMLDivElement>;

export function ModalFooter(props: ModalFooterProps) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <div class={`flex justify-end gap-2 mt-2 ${local.class ?? ""}`} {...rest}>
      {local.children}
    </div>
  );
}
