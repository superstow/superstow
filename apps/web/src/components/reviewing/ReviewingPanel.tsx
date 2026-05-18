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
  const view = () => props.view ?? "pending";
  const isHistory = () => view() === "history";
  const heading = () => (isHistory() ? "History" : "Pending review");
  const subtitle = () =>
    isHistory()
      ? "Proposals you've accepted, rejected, or dismissed."
      : "Proposals from paired MCP clients waiting on your review.";

  onMount(() => {
    if (!getContentKey()) props.onUnauthorized?.();
  });

  const [resource, { refetch }] = createResource(() => {
    const key = getContentKey();
    if (!key) return null;
    return { status: isHistory() ? "resolved" : "pending", key } as const;
  }, loadProposals);

  // Proposals whose optimistic action is in flight or queued for undo.
  // Hides them from the rendered list without waiting for the next
  // refetch — the undo toast can still restore them.
  const [hidden, setHidden] = createSignal(new Set<string>());
  const [busyIds, setBusyIds] = createSignal(new Set<string>());
  const toasts = createToastStack();

  function hide(id: string) {
    setHidden((prev) => new Set(prev).add(id));
  }
  function reveal(id: string) {
    setHidden((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }
  function setBusy(id: string, on: boolean) {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function commitAction(
    proposalId: string,
    label: string,
    fn: () => Promise<unknown>,
  ): Promise<void> {
    setBusy(proposalId, true);
    hide(proposalId);
    try {
      await fn();
      toasts.push({
        message: label,
        durationMs: UNDO_TIMEOUT_MS,
        tone: "neutral",
        action: { label: "Undo", onAct: () => void undoAction(proposalId) },
      });
    } catch (err) {
      reveal(proposalId);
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
      reveal(proposalId);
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
    void commitAction(proposalId, "Accepted.", () => api.proposals.accept(proposalId, {}));
  }

  function onDiscard(proposalId: string) {
    void commitAction(proposalId, "Discarded.", () => api.proposals.dismiss(proposalId));
  }

  const visibleItems = createMemo(() => {
    const items = resource() ?? [];
    const h = hidden();
    return items.filter((item) => !h.has(item.proposal.proposal_id));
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
                      onAccept={isHistory() ? undefined : onAccept}
                      onDiscard={isHistory() ? undefined : onDiscard}
                      busy={busyIds().has(item.proposal.proposal_id)}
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
