import { For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import type { TreeLeaf } from "@/lib/notes/tree";

type Props = {
  open: boolean;
  /** Display name of the note being deleted. */
  noteName: string;
  /** Live notes whose frontmatter refs point at this note. */
  referrers: ReadonlyArray<TreeLeaf>;
  /** Folder paths this note is the promoted project for. */
  boundFolders: ReadonlyArray<string>;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * Delete confirmation that surfaces danglers before a referenced note is
 * removed: the inbound-ref notes (which would point at a deleted note) and any
 * folders this note is the promoted project for (which would fall back to
 * Unassigned). The delete is a soft delete — recoverable from Trash — so this
 * is a deliberate-resolution prompt, not a destructive warning.
 */
export function DeleteNoteDialog(props: Props) {
  return (
    <Modal open={props.open} onClose={props.onCancel} labelledBy="delete-note-title">
      <ModalHeader id="delete-note-title">Delete “{props.noteName}”?</ModalHeader>
      <ModalBody>
        <Show when={props.referrers.length > 0}>
          <div class="flex flex-col gap-1">
            <p class="font-sans text-caption text-fg-secondary">
              {props.referrers.length === 1
                ? "1 note references this note and will be left with a dangling link:"
                : `${props.referrers.length} notes reference this note and will be left with dangling links:`}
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

        <Show when={props.boundFolders.length > 0}>
          <p class="font-sans text-caption text-fg-secondary">
            This note is the project for{" "}
            <span class="text-fg">{props.boundFolders.join(", ")}</span> — those folders will fall
            back to Unassigned.
          </p>
        </Show>

        <p class="font-sans text-caption text-fg-tertiary">
          The note moves to Trash and can be restored.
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
