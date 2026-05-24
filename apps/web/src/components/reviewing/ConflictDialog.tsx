import { createUniqueId, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import type { ConflictDetails } from "@/lib/api/types";

type Props = {
  open: boolean;
  details: ConflictDetails | null;
  /** Open the edit-first panel so the user can rebase their accept on the new head. */
  onEditFirst: () => void;
  /** Discard the proposal entirely — the changed paragraphs aren't worth a rewrite. */
  onDiscard: () => void;
  /** Close without acting; the proposal stays pending in the queue. */
  onCancel: () => void;
};

/**
 * Surfaces when an accept request returns 409 with `code: "conflict"`.
 * The target note has changed since the proposal was created; the
 * user picks between rebasing via edit-first, discarding the proposal,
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
          The note this proposal targets has been edited since the agent read it. Accepting the
          proposal as-is would overwrite or duplicate the more recent content. Choose how to
          proceed.
        </p>
        <Show when={props.details && props.details.changed_paragraphs.length > 0}>
          <div
            class="rounded-md border border-hairline-2 bg-surface-raised p-3 flex flex-col gap-2"
            data-testid="conflict-changed-paragraphs"
          >
            <p class="font-sans text-caption text-fg-tertiary uppercase tracking-wide">
              Changed paragraphs
            </p>
            <ul class="flex flex-col gap-1 list-none pl-0">
              <For each={props.details?.changed_paragraphs ?? []}>
                {(paragraph) => (
                  <li class="font-mono text-caption text-fg-secondary">
                    <span class="text-fg-tertiary">{paragraph.paragraph_id}</span>
                    <span class="ml-2">{paragraph.preview}</span>
                  </li>
                )}
              </For>
            </ul>
          </div>
        </Show>
      </ModalBody>
      <ModalFooter>
        <Button variant="ghost" size="sm" onClick={props.onCancel}>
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
