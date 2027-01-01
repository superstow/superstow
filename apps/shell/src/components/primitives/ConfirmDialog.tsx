import { createUniqueId, type JSX, Show } from "solid-js";
import { Button } from "./Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "./Modal";

type ConfirmDialogProps = {
  /** The heading's id, which names the dialog. */
  readonly titleId?: string;
  readonly title: JSX.Element;
  /** What the confirm button says, e.g. "Move to Trash". */
  readonly confirmLabel: JSX.Element;
  /** Whether the confirmed action is still running. */
  readonly busy?: boolean;
  /** What the confirm button says while busy. */
  readonly busyLabel?: JSX.Element;
  /** Why the confirmed action failed, leaving the dialog open to retry. */
  readonly error?: JSX.Element;
  /** danger for a step that removes something; primary otherwise. Default primary. */
  readonly tone?: "danger" | "primary";
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  /** What will happen, in the dialog's body. */
  readonly children: JSX.Element;
};

/**
 * A yes-or-no question in a modal: a title, what will happen, then Cancel and
 * the confirm button. It opens on Cancel, the safe choice. Escape, the backdrop
 * and the close button cancel unless the confirmed action is still running.
 */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const fallbackId = createUniqueId();
  const titleId = () => props.titleId ?? fallbackId;
  return (
    <Modal
      open
      onClose={props.onCancel}
      labelledBy={titleId()}
      busy={props.busy}
      dismissible={!props.busy}
    >
      <ModalHeader id={titleId()}>{props.title}</ModalHeader>
      <ModalBody>
        {props.children}
        <Show when={props.error}>
          <p role="alert" class="m-0 font-sans text-caption text-danger">
            {props.error}
          </p>
        </Show>
      </ModalBody>
      <ModalFooter>
        <Button
          autofocus
          variant="secondary"
          size="sm"
          disabled={props.busy}
          onClick={props.onCancel}
        >
          Cancel
        </Button>
        <Button
          variant={props.tone ?? "primary"}
          size="sm"
          disabled={props.busy}
          onClick={props.onConfirm}
        >
          {props.busy ? (props.busyLabel ?? props.confirmLabel) : props.confirmLabel}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
