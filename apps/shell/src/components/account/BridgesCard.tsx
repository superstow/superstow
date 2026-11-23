import { A } from "@solidjs/router";
import { createResource, For, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import type { Bridge } from "@/lib/api/types";
import { BRIDGE_PACKAGE } from "@/lib/bridges/setup";
import { newerBridgeThan } from "@/lib/bridges/version";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import { relativeTime } from "@/lib/format/datetime";
import { transport } from "@/lib/transport";
import { createArmedAction } from "@/lib/ui/armed-action";
import { ConnectAgentGuide } from "./ConnectAgentGuide";
import { ResecureSharing } from "./ResecureSharing";
import { SettingMessage, SettingsCard } from "./SettingsCard";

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
    try {
      await transport.bridges.revoke(bridgeId);
    } finally {
      // A failure can leave it "not confirmed", which the row has to show.
      await refetch();
    }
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
    <SettingsCard
      title="Bridges"
      actions={
        <A href="/connect" class="no-underline">
          <Button variant="secondary" size="sm">
            Approve by code
          </Button>
        </A>
      }
    >
      <ConnectAgentGuide nothingShared={nothingShared()} />

      <Show when={loaded()}>
        <Show
          when={active().length > 0}
          fallback={
            <p class="m-0 font-sans text-ui text-fg-secondary" data-testid="bridges-empty">
              No bridges connected yet.
            </p>
          }
        >
          <ul class="flex flex-col list-none pl-0 m-0" data-testid="bridges-list">
            <For each={active()}>
              {(bridge) => <BridgeRow bridge={bridge} action={disconnect} />}
            </For>
          </ul>
        </Show>
      </Show>
      <Show when={bridges.state === "errored"}>
        <SettingMessage tone="error">Couldn't load bridges.</SettingMessage>
      </Show>
      <Show when={disconnect.error()}>
        {(msg) => <SettingMessage tone="error">{msg()}</SettingMessage>}
      </Show>
      <ResecureSharing onDone={refetch} />
    </SettingsCard>
  );
}

function BridgeRow(props: {
  readonly bridge: Bridge;
  readonly action: ReturnType<typeof createArmedAction>;
}) {
  const id = () => props.bridge.bridge_id;
  return (
    <li class="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0 border-b border-hairline-3 last:border-b-0">
      <div class="flex flex-col gap-1 min-w-0">
        <span class="font-sans text-ui text-fg truncate">{props.bridge.label}</span>
        <span class="font-mono text-caption text-fg-tertiary">
          {props.bridge.fingerprint}
          {" · "}
          {props.bridge.last_used_at
            ? `used ${relativeTime(props.bridge.last_used_at)}`
            : "not used yet"}
        </span>
        <Show when={newerBridgeThan(props.bridge.client_version)}>
          {(latest) => (
            <span class="font-sans text-caption text-fg-secondary" data-testid="bridge-update">
              Bridge {props.bridge.client_version}. {latest()} is available: change the version in
              your agent's MCP config to {BRIDGE_PACKAGE}@{latest()} (or rebuild from source), then
              restart the agent.
            </span>
          )}
        </Show>
        <Show when={props.bridge.revoke_unconfirmed}>
          <span class="font-sans text-caption text-fg-secondary">
            Disconnect not confirmed. It may still be connected.
          </span>
        </Show>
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
            : props.bridge.revoke_unconfirmed
              ? "Retry"
              : "Disconnect"}
      </Button>
    </li>
  );
}
