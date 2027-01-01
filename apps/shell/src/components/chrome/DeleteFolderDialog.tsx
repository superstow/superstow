import { ConfirmDialog } from "@/components/primitives/ConfirmDialog";
import { ReferrerList } from "@/components/primitives/ReferrerList";
import { leafName } from "@/lib/notes/paths";
import type { TreeLeaf } from "@/lib/notes/tree";

type Props = {
  /** Full path of the folder being deleted. */
  folderPath: string;
  /** Number of live notes that sit under this folder prefix. */
  noteCount: number;
  /** Live notes outside the folder with a link, in frontmatter or text, to a note inside it. */
  referrers: ReadonlyArray<TreeLeaf>;
  /** Some notes' text could not be read, so links in it were not checked. */
  textUnread: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * Folder delete confirmation that surfaces inbound refs from outside the
 * folder before the folder and its notes are moved to trash. The folder
 * marker and all notes under its path prefix are soft-deleted together.
 */
export function DeleteFolderDialog(props: Props) {
  const folderName = () => leafName(props.folderPath);
  return (
    <ConfirmDialog
      titleId="delete-folder-title"
      title={<>Move folder “{folderName()}” to Trash?</>}
      confirmLabel="Move to Trash"
      busy={props.busy}
      busyLabel="Moving to Trash…"
      error={props.error}
      tone="danger"
      onConfirm={props.onConfirm}
      onCancel={props.onCancel}
    >
      <p class="font-sans text-caption text-fg-secondary">
        {props.noteCount === 0
          ? "This folder is empty."
          : props.noteCount === 1
            ? "1 note inside this folder will move to Trash."
            : `${props.noteCount} notes inside this folder will move to Trash.`}
      </p>

      <ReferrerList
        lead={
          props.referrers.length === 1
            ? "1 note outside this folder references a note inside it and will be left with a dangling link:"
            : `${props.referrers.length} notes outside this folder reference notes inside it and will be left with dangling links:`
        }
        referrers={props.referrers}
        textUnread={props.textUnread}
      />

      <p class="font-sans text-caption text-fg-tertiary">
        The folder and its notes can be restored from Trash.
      </p>
    </ConfirmDialog>
  );
}
