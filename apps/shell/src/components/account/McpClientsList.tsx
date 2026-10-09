import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { McpPairing } from "@/lib/api/types";
import { relativeTime } from "@/lib/format/datetime";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { AddPairingModal } from "./AddPairingModal";
import { describeExpiry, hasExpired } from "./pairing-ttl";
import { RemintPairingModal } from "./RemintPairingModal";

const CONFIRM_TIMEOUT_MS = 5000;

export function McpClientsList() {
  const [pairings, { refetch }] = createResource(() => transport.pairings.list());
  const [armedId, setArmedId] = createSignal<string | null>(null);
  const [pendingId, setPendingId] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [addOpen, setAddOpen] = createSignal(false);
  const [remint, setRemint] = createSignal<McpPairing | null>(null);
  let disarmTimer: ReturnType<typeof setTimeout> | null = null;

  function arm(pairingId: string) {
    if (disarmTimer) clearTimeout(disarmTimer);
    setArmedId(pairingId);
    disarmTimer = setTimeout(() => setArmedId(null), CONFIRM_TIMEOUT_MS);
  }

  async function commit(pairingId: string) {
    if (disarmTimer) clearTimeout(disarmTimer);
    setArmedId(null);
    setPendingId(pairingId);
    setError(null);
    try {
      await transport.pairings.revoke(pairingId);
      await refetch();
    } catch (err) {
      setError(err instanceof ApiErrorResponse ? err.message : "Couldn't revoke pairing.");
    } finally {
      setPendingId(null);
    }
  }

  function onRevokeClick(pairing: McpPairing) {
    if (armedId() === pairing.pairing_id) {
      void commit(pairing.pairing_id);
    } else {
      arm(pairing.pairing_id);
    }
  }

  onCleanup(() => {
    if (disarmTimer) clearTimeout(disarmTimer);
  });

  function activePairings(): ReadonlyArray<McpPairing> {
    return (pairings() ?? []).filter((p) => !p.revoked_at);
  }

  return (
    <>
      <Card
        elevation="flat"
        header={
          <div class="flex items-center justify-between gap-3">
            <span class="eyebrow-label">MCP clients</span>
            <Button variant="secondary" size="sm" onClick={() => setAddOpen(true)}>
              <span class="i-iconoir-plus icon-sm" aria-hidden="true" />
              Add MCP client
            </Button>
          </div>
        }
      >
        <Show
          when={!pairings.loading}
          fallback={<p class="font-sans text-caption text-fg-tertiary">Loading…</p>}
        >
          <Show
            when={pairings()}
            fallback={<p class="font-sans text-caption text-danger">Couldn't load MCP clients.</p>}
          >
            <Show
              when={activePairings().length > 0}
              fallback={
                <p class="font-sans text-body text-fg-secondary">No MCP clients paired yet.</p>
              }
            >
              <ul class="flex flex-col list-none pl-0">
                <For each={activePairings()}>
                  {(pairing) => (
                    <li class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 py-3 border-b border-hairline-3 last:border-b-0">
                      <div class="flex flex-col gap-1 min-w-0">
                        <span class="font-sans text-ui text-fg truncate">{pairing.label}</span>
                        <span class="font-sans text-caption text-fg-tertiary">
                          <Show
                            when={pairing.last_used_at}
                            fallback={<>Added {relativeTime(pairing.created_at)}</>}
                          >
                            Last used {relativeTime(pairing.last_used_at as string)}
                          </Show>
                        </span>
                        <span
                          class="font-sans text-caption"
                          classList={{
                            "text-warning": hasExpired(pairing.expires_at),
                            "text-fg-tertiary": !hasExpired(pairing.expires_at),
                          }}
                        >
                          {describeExpiry(pairing.expires_at)}
                          {hasExpired(pairing.expires_at) ? " — re-mint to restore access" : ""}
                        </span>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={pendingId() === pairing.pairing_id}
                        onClick={() => setRemint(pairing)}
                      >
                        Re-mint
                      </Button>
                      <Button
                        variant={armedId() === pairing.pairing_id ? "danger" : "secondary"}
                        size="sm"
                        disabled={pendingId() === pairing.pairing_id}
                        onClick={() => onRevokeClick(pairing)}
                      >
                        {pendingId() === pairing.pairing_id
                          ? "Revoking…"
                          : armedId() === pairing.pairing_id
                            ? "Click again to revoke"
                            : "Revoke"}
                      </Button>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        </Show>

        <Show when={error()}>
          <p class="font-sans text-caption text-danger pt-3" role="alert">
            {error()}
          </p>
        </Show>
      </Card>

      <AddPairingModal
        open={addOpen()}
        onClose={() => setAddOpen(false)}
        onCreated={() => void refetch()}
      />
      <RemintPairingModal
        pairing={remint()}
        onClose={() => setRemint(null)}
        onReminted={() => void refetch()}
      />
    </>
  );
}
