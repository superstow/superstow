import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { McpPairing } from "@/lib/api/types";
import { relativeTime } from "@/lib/format/datetime";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { AddPairingModal } from "./AddPairingModal";
import { describeExpiry, hasExpired } from "./pairing-ttl";
import { RemintPairingModal } from "./RemintPairingModal";

type Props = {
  accountId: string;
};

const CONFIRM_TIMEOUT_MS = 5000;

export function McpClientsList(props: Props) {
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
                        <PairingLimits pairing={pairing} onSaved={() => void refetch()} />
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
        accountId={props.accountId}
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

/** Bounds mirror the server's validation (single source for the inputs + guard). */
const PER_MIN = { min: 1, max: 600 } as const;
const HOURLY = { min: 0, max: 2000 } as const;

const inRange = (n: number, b: { min: number; max: number }) =>
  Number.isFinite(n) && n >= b.min && n <= b.max;

/** Per-pairing rate limits: a compact summary that expands to two bounded inputs. */
function PairingLimits(props: { pairing: McpPairing; onSaved: () => void }) {
  const [editing, setEditing] = createSignal(false);
  const [perMin, setPerMin] = createSignal(props.pairing.rate_limit_per_minute);
  const [hourly, setHourly] = createSignal(props.pairing.auto_accept_hourly_cap);
  const [saving, setSaving] = createSignal(false);
  const [err, setErr] = createSignal<string | null>(null);

  // An empty field yields NaN; gate Save (and the request) on both being in range.
  const valid = () => inRange(perMin(), PER_MIN) && inRange(hourly(), HOURLY);

  async function save() {
    if (!valid()) return;
    setSaving(true);
    setErr(null);
    try {
      await transport.pairings.setLimits(props.pairing.pairing_id, {
        rate_limit_per_minute: perMin(),
        auto_accept_hourly_cap: hourly(),
      });
      setEditing(false);
      props.onSaved();
    } catch (e) {
      setErr(e instanceof ApiErrorResponse ? e.message : "Couldn't update limits.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Show
      when={editing()}
      fallback={
        <button
          type="button"
          class="font-sans text-caption text-fg-tertiary text-left bg-transparent border-none cursor-pointer p-0 hover:text-fg-secondary focus-ring rounded-sm w-fit"
          onClick={() => setEditing(true)}
        >
          {props.pairing.rate_limit_per_minute}/min · {props.pairing.auto_accept_hourly_cap}/hr
          auto-accept · <span class="text-accent-text">edit limits</span>
        </button>
      }
    >
      <div class="flex items-center gap-2 flex-wrap font-sans text-caption text-fg-secondary">
        <label class="flex items-center gap-1">
          req/min
          <input
            type="number"
            min={PER_MIN.min}
            max={PER_MIN.max}
            value={perMin()}
            onInput={(e) => setPerMin(Number(e.currentTarget.value))}
            class="w-16 px-1 py-0.5 rounded-sm border border-hairline-2 bg-transparent text-fg focus-ring outline-none"
          />
        </label>
        <label class="flex items-center gap-1">
          auto-accept/hr
          <input
            type="number"
            min={HOURLY.min}
            max={HOURLY.max}
            value={hourly()}
            onInput={(e) => setHourly(Number(e.currentTarget.value))}
            class="w-16 px-1 py-0.5 rounded-sm border border-hairline-2 bg-transparent text-fg focus-ring outline-none"
          />
        </label>
        <Button
          variant="secondary"
          size="sm"
          disabled={saving() || !valid()}
          onClick={() => void save()}
        >
          {saving() ? "Saving…" : "Save"}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setEditing(false)}>
          Cancel
        </Button>
        <Show when={err()}>
          <span class="text-danger" role="alert">
            {err()}
          </span>
        </Show>
      </div>
    </Show>
  );
}
