import {
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { createStore } from "solid-js/store";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { createToastStack, ToastStack } from "@/components/primitives/Toast";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { ConflictDetails, Op, ProposalStatus } from "@/lib/api/types";
import { adForOpUnderProposal, EnvelopeError, encryptEnvelope, getContentKey } from "@/lib/crypto";
import { ConflictDialog } from "./ConflictDialog";
import { EmptyQueue } from "./EmptyQueue";
import { ProposalCard } from "./ProposalCard";
import { projectProposals } from "./proposal-data";

function asConflictDetails(value: unknown): ConflictDetails | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.current_head_op_id !== "string" || !Array.isArray(v.changed_paragraphs)) {
    return null;
  }
  // Validate each entry too — a malformed array slipping through here
  // would render `undefined` strings in the dialog. Server is the trust
  // boundary, but the cast above claims a fully-typed shape so we owe
  // the runtime check.
  for (const entry of v.changed_paragraphs) {
    if (!entry || typeof entry !== "object") return null;
    const e = entry as Record<string, unknown>;
    if (typeof e.paragraph_id !== "string" || typeof e.preview !== "string") return null;
  }
  return value as ConflictDetails;
}

type Props = {
  view?: "pending" | "history";
  onUnauthorized?: () => void;
};

type LoadError = "unauthorized" | "network";
type LoadResult = ReturnType<typeof projectProposals>;

/** Duration the user has to undo an action before it's committed. */
const UNDO_TIMEOUT_MS = 10_000;

async function loadProposals(args: {
  status: ProposalStatus | "pending" | "resolved";
  key: Uint8Array;
}): Promise<LoadResult> {
  try {
    const [proposals, pairings] = await Promise.all([
      api.proposals.list(args.status as "pending" | "resolved"),
      api.pairings.list(),
    ]);
    return projectProposals(proposals, pairings, args.key);
  } catch (err) {
    if (err instanceof ApiErrorResponse && err.code === "not_authenticated") {
      throw "unauthorized" satisfies LoadError;
    }
    throw "network" satisfies LoadError;
  }
}

export function ReviewingPanel(props: Props) {
  const view = createMemo(() => props.view ?? "pending");
  const isHistory = createMemo(() => view() === "history");
  const heading = createMemo(() => (isHistory() ? "History" : "Pending review"));
  const subtitle = createMemo(() =>
    isHistory()
      ? "Proposals you've accepted, rejected, or dismissed."
      : "Proposals from paired MCP clients waiting on your review.",
  );

  onMount(() => {
    if (!getContentKey()) props.onUnauthorized?.();
  });

  const [resource, { refetch }] = createResource(() => {
    const key = getContentKey();
    if (!key) return null;
    return { status: isHistory() ? "resolved" : "pending", key } as const;
  }, loadProposals);

  // Per-proposal optimistic + busy + editing flags. `createStore` gives
  // O(1) fine-grained reactivity — toggling one id doesn't invalidate
  // other cards' reads. `hidden` covers both optimistically-hidden cards
  // (action in flight or pending toast auto-dismiss) and undo-restored
  // ones once the refetch lands. `editing` is the per-proposal expanded
  // state for the edit-first panel.
  const [hidden, setHidden] = createStore<Record<string, boolean>>({});
  const [busy, setBusy] = createStore<Record<string, boolean>>({});
  const [editing, setEditing] = createStore<Record<string, boolean>>({});
  // Single-active conflict dialog. v1 funnels conflicts one-at-a-time
  // through this dialog; bulk-conflict surfaces are out of scope.
  const [conflict, setConflict] = createSignal<{
    proposalId: string;
    details: ConflictDetails | null;
  } | null>(null);
  const toasts = createToastStack();

  /**
   * Run an optimistic action with a 10-second undo affordance.
   *
   * Timing note: the toast is pushed *after* the API resolves. On a
   * slow network the card hides for the duration of the request with
   * no toast visible — the undo window starts counting from server-ack
   * rather than user-click. Spec-wise this is slightly off (the user
   * arguably expects the timer to start when they click), but the
   * alternative (push-toast-then-rollback-on-error) introduces a
   * window where Undo can be clicked before the action has reached
   * the server, which needs careful cancellation. Revisit when
   * real-world latency makes the gap visible.
   */
  async function runActionWithUndo(
    proposalId: string,
    label: string,
    fn: () => Promise<unknown>,
  ): Promise<void> {
    setBusy(proposalId, true);
    setHidden(proposalId, true);
    try {
      await fn();
      toasts.push({
        message: label,
        durationMs: UNDO_TIMEOUT_MS,
        tone: "neutral",
        action: { label: "Undo", onAct: () => void undoAction(proposalId) },
      });
    } catch (err) {
      setHidden(proposalId, false);
      // 409 conflicts route through the dedicated dialog so the user
      // can pick edit-first / discard / cancel against the changed
      // target paragraphs. No toast — the dialog carries the message.
      if (err instanceof ApiErrorResponse && err.code === "conflict") {
        setConflict({ proposalId, details: asConflictDetails(err.details) });
        return;
      }
      const msg =
        err instanceof ApiErrorResponse
          ? err.message
          : err instanceof Error
            ? err.message
            : "Action failed.";
      toasts.push({ message: msg, tone: "danger", durationMs: 4_000 });
    } finally {
      setBusy(proposalId, false);
    }
  }

  async function undoAction(proposalId: string): Promise<void> {
    setBusy(proposalId, true);
    try {
      await api.proposals.undo(proposalId);
      await refetch();
      setHidden(proposalId, false);
    } catch (err) {
      const msg =
        err instanceof ApiErrorResponse
          ? err.message
          : err instanceof Error
            ? err.message
            : "Undo failed.";
      toasts.push({ message: msg, tone: "danger", durationMs: 4_000 });
    } finally {
      setBusy(proposalId, false);
    }
  }

  function onAccept(proposalId: string) {
    void runActionWithUndo(proposalId, "Accepted.", () => api.proposals.accept(proposalId, {}));
  }

  function onDiscard(proposalId: string) {
    void runActionWithUndo(proposalId, "Discarded.", () => api.proposals.dismiss(proposalId));
  }

  function onToggleEditFirst(proposalId: string) {
    setEditing(proposalId, (prev) => !prev);
  }

  function onCancelEdit(proposalId: string) {
    setEditing(proposalId, false);
  }

  function onConflictEditFirst() {
    const current = conflict();
    if (!current) return;
    setConflict(null);
    setEditing(current.proposalId, true);
  }

  function onConflictDiscard() {
    const current = conflict();
    if (!current) return;
    setConflict(null);
    onDiscard(current.proposalId);
  }

  function onConflictCancel() {
    setConflict(null);
  }

  /**
   * Accept-with-edits flow.
   *
   * Builds a single client-encrypted op carrying the user's edited
   * body, AD-bound to `(proposal_id, TAG_OP)`. Locks the on-wire
   * shape so the backend pass can land op-application without
   * touching the request envelope.
   *
   * FIXME(backend-pass): the `kind: "replace_body"` op kind is
   * provisional. The real backend must accept it (or rename to match
   * the spec's eventual op-taxonomy) and apply the ciphertext payload
   * to either (a) materialise a brand-new note for new-note proposals
   * — including honouring the optional path override — or (b) replace
   * the target note's body for edit proposals. Until then the mock
   * stores the op opaquely and acceptance status is the only visible
   * change.
   */
  function onAcceptWithEdits(proposalId: string, edited: { body: string; path: string | null }) {
    setEditing(proposalId, false);
    const key = getContentKey();
    if (!key) {
      toasts.push({
        message: "Sign in again to apply edits.",
        tone: "danger",
        durationMs: 4_000,
      });
      return;
    }
    let payloadCiphertext: string;
    try {
      const ad = adForOpUnderProposal(proposalId);
      payloadCiphertext = encryptEnvelope(edited.body, key, ad);
    } catch (err) {
      const msg =
        err instanceof EnvelopeError
          ? `Couldn't encrypt the edit (${err.code}).`
          : "Couldn't encrypt the edit.";
      toasts.push({ message: msg, tone: "danger", durationMs: 4_000 });
      return;
    }
    const editedOp: Omit<Op, "op_id" | "created_at" | "note_id"> = {
      kind: "replace_body",
      payload_ciphertext: payloadCiphertext,
      // `nonce` and `associated_data` on the wire type are vestigial —
      // both live inside the envelope itself. Same vestigial-field
      // story as the snapshot path.
      nonce: "",
      associated_data: "",
    };
    void runActionWithUndo(proposalId, "Accepted with edits.", () =>
      api.proposals.accept(proposalId, { edited_ops: [editedOp] }),
    );
  }

  const visibleItems = createMemo(() => {
    const items = resource() ?? [];
    return items.filter((item) => !hidden[item.proposal.proposal_id]);
  });

  const loadError = createMemo<LoadError | null>(() => {
    const err = resource.error as unknown;
    if (err === "unauthorized" || err === "network") return err;
    return null;
  });

  return (
    <div class="mx-auto w-full max-w-3xl px-6 py-12 flex flex-col gap-6">
      <header class="flex flex-col gap-2">
        <Eyebrow>Reviewing</Eyebrow>
        <h1 class="font-serif text-h1 text-fg">{heading()}</h1>
        <p class="font-sans text-body text-fg-secondary">{subtitle()}</p>
      </header>

      <Switch>
        <Match when={resource.loading}>
          <p class="font-sans text-caption text-fg-tertiary">Loading…</p>
        </Match>

        <Match when={loadError() === "network"}>
          <Card elevation="flat" class="flex flex-col gap-2">
            <h2 class="font-serif text-h3 text-fg">Couldn't load proposals.</h2>
            <p class="font-sans text-body text-fg-secondary">
              Check your connection and refresh the page.
            </p>
          </Card>
        </Match>

        <Match when={resource() !== undefined}>
          <Show when={visibleItems().length > 0} fallback={<EmptyQueue variant={view()} />}>
            <ul class="flex flex-col gap-4" data-testid="proposal-queue">
              <For each={visibleItems()}>
                {(item) => (
                  <li>
                    <ProposalCard
                      item={item}
                      mode={isHistory() ? "readonly" : "actionable"}
                      onAccept={isHistory() ? undefined : onAccept}
                      onDiscard={isHistory() ? undefined : onDiscard}
                      onEditFirst={isHistory() ? undefined : onToggleEditFirst}
                      onAcceptWithEdits={isHistory() ? undefined : onAcceptWithEdits}
                      onCancelEdit={isHistory() ? undefined : onCancelEdit}
                      editing={editing[item.proposal.proposal_id]}
                      busy={busy[item.proposal.proposal_id]}
                    />
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Match>
      </Switch>

      <ToastStack toasts={toasts.toasts()} onDismiss={toasts.dismiss} />

      <ConflictDialog
        open={conflict() !== null}
        details={conflict()?.details ?? null}
        onEditFirst={onConflictEditFirst}
        onDiscard={onConflictDiscard}
        onCancel={onConflictCancel}
      />
    </div>
  );
}
