import { For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import type { TreeLeaf } from "@/lib/notes/tree";

type Props = {
  open: boolean;
  /** Full path of the folder being deleted. */
  folderPath: string;
  /** Number of live notes that sit under this folder prefix. */
  noteCount: number;
  /** Live notes outside the folder whose frontmatter refs point at notes inside it. */
  referrers: ReadonlyArray<TreeLeaf>;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * Folder delete confirmation that surfaces inbound refs from outside the
 * folder before the folder and its notes are moved to trash. The folder
 * marker and all notes under its path prefix are soft-deleted together.
 */
export function DeleteFolderDialog(props: Props) {
  const folderName = () => props.folderPath.split("/").pop() ?? props.folderPath;
  return (
    <Modal open={props.open} onClose={props.onCancel} labelledBy="delete-folder-title">
      <ModalHeader id="delete-folder-title">Delete folder “{folderName()}”?</ModalHeader>
      <ModalBody>
        <p class="font-sans text-caption text-fg-secondary">
          {props.noteCount === 0
            ? "This folder is empty."
            : props.noteCount === 1
              ? "1 note inside this folder will move to Trash."
              : `${props.noteCount} notes inside this folder will move to Trash.`}
        </p>

        <Show when={props.referrers.length > 0}>
          <div class="flex flex-col gap-1">
            <p class="font-sans text-caption text-fg-secondary">
              {props.referrers.length === 1
                ? "1 note outside this folder references a note inside it and will be left with a dangling link:"
                : `${props.referrers.length} notes outside this folder reference notes inside it and will be left with dangling links:`}
            </p>
            <ul class="flex flex-col gap-0.5 list-none pl-0 max-h-40 overflow-y-auto">
              <For each={props.referrers}>
                {(r) => (
                  <li class="font-sans text-caption text-fg truncate">
                    <span
                      class="i-iconoir-arrow-up-right icon-xs text-fg-tertiary"
                      aria-hidden="true"
                    />{" "}
                    {r.name}
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>

        <p class="font-sans text-caption text-fg-tertiary">
          The folder and its notes can be restored from Trash.
        </p>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" size="sm" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button variant="danger" size="sm" disabled={props.busy} onClick={props.onConfirm}>
          Move to Trash
        </Button>
      </ModalFooter>
    </Modal>
  );
}
