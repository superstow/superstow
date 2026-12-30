import { createUniqueId } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";

type Props = {
  open: boolean;
  /** Open the proposal in the review editor, merged onto the note as it is now. */
  onEditFirst: () => void;
  /** Discard the proposal entirely: the changed note is not worth a rewrite. */
  onDiscard: () => void;
  /** Close without acting; the proposal stays pending in the queue. */
  onCancel: () => void;
};

/**
 * Surfaces when an accept request returns 409 with `code: "conflict"`.
 * The target note has changed since the proposal was created; the
 * user picks between merging in the review editor, discarding the proposal,
 * or cancelling to leave it pending.
 */
export function ConflictDialog(props: Props) {
  // Unique per instance — guards against id collisions if multiple
  // dialogs are ever co-rendered (the panel uses a single-active
  // signal today, but the primitive itself shouldn't assume).
  const titleId = createUniqueId();
  return (
    <Modal open={props.open} onClose={props.onCancel} labelledBy={titleId}>
      <ModalHeader id={titleId}>Target note changed</ModalHeader>
      <ModalBody>
        <p>
          This note changed after the agent read it, so accepting the proposal as it is would
          replace the newer text. Edit first opens both versions merged, for you to check before
          accepting.
        </p>
      </ModalBody>
      <ModalFooter>
        <Button autofocus variant="secondary" size="sm" onClick={props.onCancel}>
          Cancel
        </Button>
        <Button variant="danger" size="sm" onClick={props.onDiscard}>
          Discard
        </Button>
        <Button variant="primary" size="sm" onClick={props.onEditFirst}>
          Edit first
        </Button>
      </ModalFooter>
    </Modal>
  );
}
