import { ConfirmDialog } from "@/components/primitives/ConfirmDialog";
import { ReferrerList } from "@/components/primitives/ReferrerList";
import type { TreeLeaf } from "@/lib/notes/tree";

type Props = {
  /** Display name of the note being deleted. */
  noteName: string;
  /** Live notes with a link to this note, in frontmatter or in their text. */
  referrers: ReadonlyArray<TreeLeaf>;
  /** Some notes' text could not be read, so links in it were not checked. */
  textUnread: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
};

/**
 * Delete confirmation that surfaces danglers before a referenced note is
 * removed: the inbound-ref notes that would be left pointing at a deleted note.
 * The delete is a soft delete — recoverable from Trash — so this is a
 * deliberate-resolution prompt, not a destructive warning.
 */
export function DeleteNoteDialog(props: Props) {
  return (
    <ConfirmDialog
      titleId="delete-note-title"
      title={<>Move “{props.noteName}” to Trash?</>}
      confirmLabel="Move to Trash"
      busy={props.busy}
      busyLabel="Moving to Trash…"
      error={props.error}
      tone="danger"
      onConfirm={props.onConfirm}
      onCancel={props.onCancel}
    >
      <ReferrerList
        lead={
          props.referrers.length === 1
            ? "1 note references this note and will be left with a dangling link:"
            : `${props.referrers.length} notes reference this note and will be left with dangling links:`
        }
        referrers={props.referrers}
        textUnread={props.textUnread}
      />

      <p class="font-sans text-caption text-fg-tertiary">
        The note moves to Trash and can be restored.
      </p>
    </ConfirmDialog>
  );
}
