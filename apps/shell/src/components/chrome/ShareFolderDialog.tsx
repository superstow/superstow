import { Button } from "@/components/primitives/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";

type Props = {
  open: boolean;
  /** Full path of the folder about to be shared. */
  folderPath: string;
  /** Number of live notes that sit under this folder prefix. */
  noteCount: number;
  /** The level being set: both open the folder to agents. */
  level: "shared" | "trusted";
  /** False once paid time has ended: trusted writes wait for review. */
  directWrites?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * Confirmation before a folder with a lot in it is opened to agents, whether
 * as shared or as trusted.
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
      <ModalHeader id="share-folder-title">
        {props.level === "trusted" ? "Trust" : "Share"} “{folderName()}” with agents?
      </ModalHeader>
      <ModalBody>
        <p class="font-sans text-caption text-fg-secondary">
          {props.noteCount === 1
            ? "1 note in this folder becomes readable by the agents you have paired."
            : `${props.noteCount} notes in this folder become readable by the agents you have paired.`}{" "}
          Subfolders are included, unless you hold one back individually.
        </p>
        {props.level === "trusted" ? (
          <p class="font-sans text-caption text-fg-secondary">
            {props.directWrites === false
              ? "Your paid time ended, so their changes here come to you for review until you add time."
              : "Their changes here land straight away, with a record you can undo. Deletes always come to you for review."}
          </p>
        ) : (
          <p class="font-sans text-caption text-fg-secondary">
            Their changes come to you for review before anything lands.
          </p>
        )}
        <p class="font-sans text-caption text-fg-secondary">
          Nothing else in your vault becomes readable. Notes outside this folder are not sent rather
          than filtered out later.
        </p>
        <p class="font-sans text-caption text-fg-tertiary">
          You can make it private again at any time, and agents stop being able to read it. That
          cannot undo what an agent has already read.
        </p>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" size="sm" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" disabled={props.busy} onClick={props.onConfirm}>
          {props.level === "trusted" ? "Trust folder" : "Share folder"}
        </Button>
      </ModalFooter>
    </Modal>
  );
}
