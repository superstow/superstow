import { createMemo, createResource, For, Match, onMount, Show, Switch } from "solid-js";
import { createStore } from "solid-js/store";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { createToastStack, ToastStack } from "@/components/primitives/Toast";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { ProposalStatus } from "@/lib/api/types";
import { getContentKey } from "@/lib/crypto";
import { EmptyQueue } from "./EmptyQueue";
import { ProposalCard } from "./ProposalCard";
import { projectProposals } from "./proposal-data";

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

  /**
   * Accept-with-edits flow.
   *
   * The mock backend ignores `edited_ops` entirely (and the wire type
   * keeps ops opaque), so passing an empty array preserves the
   * contract shape while deferring real op-construction to the
   * backend pass. The edited body and destination path are computed
   * client-side but cannot land on the mock until the real server
   * teaches the proposal-accept path how to materialise ops from a
   * (currentBody, editedBody) diff.
   */
  function onAcceptWithEdits(proposalId: string, _edited: { body: string; path: string | null }) {
    setEditing(proposalId, false);
    void runActionWithUndo(proposalId, "Accepted with edits.", () =>
      api.proposals.accept(proposalId, { edited_ops: [] }),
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
    </div>
  );
}
