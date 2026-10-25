import { A } from "@solidjs/router";
import { createResource, For, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { Bridge } from "@/lib/api/types";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import { relativeTime } from "@/lib/format/datetime";
import { transport } from "@/lib/transport";
import { createArmedAction } from "@/lib/ui/armed-action";
import { ConnectAgentGuide } from "./ConnectAgentGuide";

/**
 * Settings → Agents → Bridges: how to connect one, and the ones connected.
 *
 * Disconnecting a bridge also rotates the shared key, so the bridge cannot
 * read anything written after, even with what it already holds. That takes a
 * moment on a large vault, which the pending state covers.
 */
export function BridgesCard() {
  const [bridges, { refetch }] = createResource(() => transport.bridges.list());
  const disconnect = createArmedAction(async (bridgeId) => {
    await transport.bridges.revoke(bridgeId);
    await refetch();
  }, "Couldn't disconnect the bridge.");
  // Only read `.latest` once it holds a value: on an errored resource it
  // rethrows, which would take the whole Settings page down with this card.
  const loaded = () => bridges.state === "ready" || bridges.state === "refreshing";
  const active = () =>
    (loaded() ? (bridges.latest ?? []) : []).filter((b) => b.revoked_at === null);
  // Whether anything is shared with agents, once the rules have loaded.
  const rules = createFolderSettingsStore().resource;
  onMount(enableFolderSettingsOnClient);
  const nothingShared = () =>
    rules.state === "ready" || rules.state === "refreshing"
      ? (rules.latest ?? []).every((r) => r.access === "private")
      : undefined;

  return (
    <Card
      elevation="flat"
      header={
        <div class="flex items-center justify-between gap-3">
          <span class="eyebrow-label">Bridges</span>
          <A href="/connect" class="no-underline">
            <Button variant="ghost" size="sm">
              Approve by code
            </Button>
          </A>
        </div>
      }
    >
      <ConnectAgentGuide nothingShared={nothingShared()} />

      <Show when={loaded()}>
        <Show
          when={active().length > 0}
          fallback={
            <p class="font-sans text-caption text-fg-tertiary mt-5" data-testid="bridges-empty">
              No bridges connected yet.
            </p>
          }
        >
          <ul class="flex flex-col list-none pl-0 m-0 mt-5" data-testid="bridges-list">
            <For each={active()}>
              {(bridge) => <BridgeRow bridge={bridge} action={disconnect} />}
            </For>
          </ul>
        </Show>
      </Show>
      <Show when={bridges.state === "errored"}>
        <p class="font-sans text-caption text-danger mt-3">Couldn't load bridges.</p>
      </Show>
      <Show when={disconnect.error()}>
        {(msg) => (
          <p role="alert" class="font-sans text-caption text-danger mt-3">
            {msg()}
          </p>
        )}
      </Show>
    </Card>
  );
}

function BridgeRow(props: {
  readonly bridge: Bridge;
  readonly action: ReturnType<typeof createArmedAction>;
}) {
  const id = () => props.bridge.bridge_id;
  return (
    <li class="flex items-center justify-between gap-4 py-3 border-b border-hairline-3 last:border-b-0">
      <div class="flex flex-col gap-1 min-w-0">
        <span class="font-sans text-ui text-fg truncate">{props.bridge.label}</span>
        <span class="font-mono text-caption text-fg-tertiary">
          {props.bridge.fingerprint}
          {" · "}
          {props.bridge.last_used_at
            ? `used ${relativeTime(props.bridge.last_used_at)}`
            : "not used yet"}
        </span>
      </div>
      <Button
        variant={props.action.armedId() === id() ? "danger" : "ghost"}
        size="sm"
        disabled={props.action.pendingId() === id()}
        onClick={() => props.action.click(id())}
      >
        {props.action.pendingId() === id()
          ? "Disconnecting…"
          : props.action.armedId() === id()
            ? "Confirm"
            : "Disconnect"}
      </Button>
    </li>
  );
}
