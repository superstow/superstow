import { createResource, Show } from "solid-js";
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
   * caller decides whether to send `edited_ops` on the accept request —
   * see the comment block in the panel.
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
 * surfaces a line-level diff above the textarea.
 *
 * Editor scope decision: `<textarea>` over ProseMirror. The proposal
 * body in v1 is plaintext markdown, ProseMirror's structured-doc
 * machinery doesn't earn its keep at this size. Upgrade when proposals
 * start carrying structured op lists on the wire.
 *
 * `edited_ops` is sent as an empty array today — the mock ignores the
 * field and there's no taxonomy on the wire type to construct a real
 * op from a textarea diff. The backend pass will reconstruct ops from
 * (current body, edited body) using the same line-diff this view
 * already computes.
 */
export function EditFirstPanel(props: Props) {
  const isNew = () => props.proposal.target_note_id === null;

  // Local working state, seeded once from props. Re-edits inside the
  // panel don't bleed back to the parent until Accept fires.
  let bodyRef!: HTMLTextAreaElement;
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
    const body = bodyRef.value;
    const path = isNew() ? (pathRef?.value.trim() ?? "") : null;
    props.onAcceptWithEdits({ body, path: path || null });
  }

  return (
    <div
      class="flex flex-col gap-3 pt-3 mt-3 border-t border-hairline-3"
      data-testid="edit-first-panel"
    >
      <Show when={isNew()}>
        <div class="flex flex-col gap-1">
          <label
            for="edit-first-path-input"
            class="font-sans text-caption text-fg-tertiary uppercase tracking-wide"
          >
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
                <DiffView before={"body" in state ? state.body : ""} after={props.proposedBody} />
              </Show>
            )}
          </Show>
        </Show>
      </Show>

      <div class="flex flex-col gap-1">
        <label
          for="edit-first-body-input"
          class="font-sans text-caption text-fg-tertiary uppercase tracking-wide"
        >
          Body
        </label>
        <textarea
          ref={(el) => {
            bodyRef = el;
          }}
          id="edit-first-body-input"
          class="font-mono text-caption bg-transparent border border-hairline-2 hover:border-hairline-1 focus:border-accent focus:outline-none rounded-sm px-3 py-2 min-h-32 w-full resize-y"
          rows={6}
          spellcheck={false}
          data-testid="edit-first-body"
        >
          {props.proposedBody}
        </textarea>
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
