import { Button } from "@/components/primitives/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";

type Props = {
  open: boolean;
  /** Full path of the folder about to be shared. */
  folderPath: string;
  /** Number of live notes that sit under this folder prefix. */
  noteCount: number;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * Confirmation before a folder with a lot in it is shared with agents.
 *
 * Sharing is otherwise a single click from a right-click menu, and the first
 * push out of a large folder is the moment the most leaves the machine at once.
 * That should be a decision rather than a side effect of a menu, which is the
 * only reason this interrupts.
 *
 * The copy is deliberately plain about the limit of un-sharing, and deliberately
 * describes only what un-sharing does *today*. Agents stop being able to read
 * the folder; nothing reaches into what one has already read. It does not
 * promise to withdraw a copy from anywhere, because nothing yet holds one --
 * and a promise kept only by the absence of the feature it describes is one
 * that quietly becomes false the day that feature ships.
 */
export function ShareFolderDialog(props: Props) {
  const folderName = () => props.folderPath.split("/").pop() ?? props.folderPath;
  return (
    <Modal open={props.open} onClose={props.onCancel} labelledBy="share-folder-title">
      <ModalHeader id="share-folder-title">Share “{folderName()}” with agents?</ModalHeader>
      <ModalBody>
        <p class="font-sans text-caption text-fg-secondary">
          {props.noteCount === 1
            ? "1 note in this folder becomes readable by the agents you have paired."
            : `${props.noteCount} notes in this folder become readable by the agents you have paired.`}{" "}
          Subfolders are included, unless you hold one back individually.
        </p>
        <p class="font-sans text-caption text-fg-secondary">
          Nothing else in your vault becomes readable. Notes outside this folder are not sent rather
          than filtered out later.
        </p>
        <p class="font-sans text-caption text-fg-tertiary">
          You can stop sharing at any time, which withdraws the copy. It cannot undo what an agent
          has already read.
        </p>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" size="sm" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" disabled={props.busy} onClick={props.onConfirm}>
          Share folder
        </Button>
      </ModalFooter>
    </Modal>
  );
}
