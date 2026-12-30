import { createUniqueId, type JSX } from "solid-js";
import { Button } from "./Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "./Modal";

type ConfirmDialogProps = {
  /** The heading's id, which names the dialog. */
  readonly titleId?: string;
  readonly title: JSX.Element;
  /** What the confirm button says, e.g. "Move to Trash". */
  readonly confirmLabel: JSX.Element;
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
 * and the close button cancel.
 */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const fallbackId = createUniqueId();
  const titleId = () => props.titleId ?? fallbackId;
  return (
    <Modal open onClose={props.onCancel} labelledBy={titleId()}>
      <ModalHeader id={titleId()}>{props.title}</ModalHeader>
      <ModalBody>{props.children}</ModalBody>
      <ModalFooter>
        <Button autofocus variant="secondary" size="sm" onClick={props.onCancel}>
          Cancel
        </Button>
        <Button variant={props.tone ?? "primary"} size="sm" onClick={props.onConfirm}>
          {props.confirmLabel}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
