import { createMemo, createResource, For, Match, onMount, Show, Switch } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { ProposalStatus } from "@/lib/api/types";
import { getContentKey } from "@/lib/crypto";
import { EmptyQueue } from "./EmptyQueue";
import { ProposalCard } from "./ProposalCard";
import { projectProposals } from "./proposal-data";

type Props = {
  /**
   * When set, the panel renders the history view (resolved proposals,
   * read-only). Default is the pending review queue.
   */
  view?: "pending" | "history";
  onUnauthorized?: () => void;
};

type LoadError = "unauthorized" | "network";

type LoadResult = ReturnType<typeof projectProposals>;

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
  const heading = () => (view() === "history" ? "History" : "Pending review");
  const subtitle = () =>
    view() === "history"
      ? "Proposals you've accepted, rejected, or dismissed."
      : "Proposals from paired MCP clients waiting on your review.";

  onMount(() => {
    if (!getContentKey()) props.onUnauthorized?.();
  });

  const [resource] = createResource(() => {
    const key = getContentKey();
    if (!key) return null;
    return { status: view() === "history" ? "resolved" : "pending", key } as const;
  }, loadProposals);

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

        <Match when={resource()}>
          {(items) => (
            <Show when={items().length > 0} fallback={<EmptyQueue variant={view()} />}>
              <ul class="flex flex-col gap-4" data-testid="proposal-queue">
                <For each={items()}>
                  {(item) => (
                    <li>
                      <ProposalCard item={item} />
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          )}
        </Match>
      </Switch>
    </div>
  );
}
