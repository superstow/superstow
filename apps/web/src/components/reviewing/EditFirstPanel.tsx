import { createResource, createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { Proposal } from "@/lib/api/types";
import { adForSnapshot, decryptEnvelope, EnvelopeError, getContentKey } from "@/lib/crypto";
import { DiffView } from "./DiffView";

const textDecoder = new TextDecoder();

type Props = {
  proposal: Proposal;
  /** Decrypted proposed body — already in the panel after the queue decrypt pass. */
  proposedBody: string;
  /** Initial destination path for new-note proposals. Suggested by the agent;
   *  the user can override. */
  initialPath?: string;
  /**
   * Fires with the (possibly edited) body when the user confirms. The
   * caller is responsible for constructing the encrypted edited_ops
   * payload for the accept request.
   */
  onAcceptWithEdits: (edited: { body: string; path: string | null }) => void;
  onCancel: () => void;
  /** True while the parent's accept call is in flight. Disables confirm. */
  busy?: boolean;
};

/**
 * Inline edit-first surface for a single proposal. For new-note
 * proposals it shows a destination-path input + body textarea. For
 * edit proposals it fetches the target snapshot, decrypts it, and
 * surfaces a live line-level diff above the textarea — the diff
 * updates as the user types so they can see their changes against
 * the current note state in real time.
 *
 * Editor scope decision: `<textarea>` over ProseMirror. The proposal
 * body in v1 is plaintext markdown, ProseMirror's structured-doc
 * machinery doesn't earn its keep at this size. Upgrade when proposals
 * start carrying structured op lists on the wire.
 */
export function EditFirstPanel(props: Props) {
  const isNew = () => props.proposal.target_note_id === null;

  // Signal-driven body so the diff above can reflect the user's
  // in-progress edits live. Seeded once from props at mount; further
  // prop changes are ignored (the panel re-mounts on a new proposal
  // via `Show`, which is the only legitimate trigger for a body swap).
  const [editedBody, setEditedBody] = createSignal(props.proposedBody);
  let pathRef: HTMLInputElement | undefined;

  // Resource: fetch + decrypt the target snapshot when this is an edit
  // proposal. New proposals skip the fetch entirely.
  type CurrentBody = { body: string } | { error: string };
  const [current] = createResource<CurrentBody | null>(async () => {
    if (isNew()) return null;
    const targetId = props.proposal.target_note_id;
    if (targetId === null) return null;
    const key = getContentKey();
    if (!key) return { error: "Sign in again to view the diff." };
    try {
      const snapshot = await api.notes.get(targetId);
      // Defence against an evil server that returns a different note's
      // snapshot under the requested id. AD reconstruction below would
      // happily verify Poly1305 against the server-supplied note_id and
      // show the wrong note as "the target's current state."
      if (snapshot.note_id !== targetId) {
        return { error: "Server returned a snapshot for a different note." };
      }
      const ad = adForSnapshot(snapshot.note_id, snapshot.snapshot_id);
      const plain = decryptEnvelope(snapshot.ciphertext, key, ad);
      return { body: textDecoder.decode(plain) };
    } catch (err) {
      if (err instanceof EnvelopeError) {
        return { error: `Couldn't decrypt the target note (${err.code}).` };
      }
      if (err instanceof ApiErrorResponse) {
        return { error: `Couldn't load the target note (${err.code}).` };
      }
      return { error: "Couldn't load the target note." };
    }
  });

  function onConfirm() {
    const body = editedBody();
    const path = isNew() ? (pathRef?.value.trim() ?? "") : null;
    props.onAcceptWithEdits({ body, path: path || null });
  }

  return (
    <div
      class="flex flex-col gap-4 pt-4 mt-3 border-t-2 border-accent"
      data-testid="edit-first-panel"
    >
      <div class="-mt-4 self-start bg-accent-soft-2 text-accent px-2 py-0.5 rounded-b-sm font-mono text-eyebrow uppercase tracking-wider">
        Editing before accept
      </div>
      <Show when={isNew()}>
        <div class="flex flex-col gap-1.5">
          <label for="edit-first-path-input" class="eyebrow-label">
            Destination path
          </label>
          <Input
            ref={(el) => {
              pathRef = el;
            }}
            id="edit-first-path-input"
            type="text"
            value={props.initialPath ?? ""}
            placeholder="e.g. inbox/2026-05-18-new-note"
            data-testid="edit-first-path"
          />
        </div>
      </Show>

      <Show when={!isNew()}>
        <Show
          when={!current.loading}
          fallback={<p class="font-sans text-caption text-fg-tertiary">Loading diff…</p>}
        >
          <Show when={current()} keyed>
            {(state) => (
              <Show
                when={"body" in state}
                fallback={
                  <p
                    class="font-sans text-caption text-danger"
                    role="alert"
                    data-testid="edit-first-diff-error"
                  >
                    {"error" in state ? state.error : "Unknown error."}
                  </p>
                }
              >
                <DiffView before={"body" in state ? state.body : ""} after={editedBody()} />
              </Show>
            )}
          </Show>
        </Show>
      </Show>

      <div class="flex flex-col gap-1.5">
        <label for="edit-first-body-input" class="eyebrow-label">
          Body
        </label>
        <textarea
          id="edit-first-body-input"
          class="font-mono text-caption bg-surface-2 text-fg border border-hairline-2 hover:border-hairline-1 focus:border-accent focus:outline-none rounded-sm px-3 py-2 min-h-32 w-full resize-y transition-colors duration-fast ease-mondview"
          rows={6}
          spellcheck={false}
          value={editedBody()}
          onInput={(e) => setEditedBody((e.currentTarget as HTMLTextAreaElement).value)}
          data-testid="edit-first-body"
        />
      </div>

      <div class="flex justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" disabled={props.busy} onClick={onConfirm}>
          Accept with my edits
        </Button>
      </div>
    </div>
  );
}
