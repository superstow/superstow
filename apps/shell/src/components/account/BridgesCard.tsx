import { A } from "@solidjs/router";
import {
  type Accessor,
  createMemo,
  createResource,
  createSignal,
  For,
  onMount,
  type Setter,
  Show,
} from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { ArmedButton } from "@/components/primitives/ArmedButton";
import { BridgeNameField } from "@/components/primitives/BridgeNameField";
import { Button } from "@/components/primitives/Button";
import { errorText } from "@/lib/api/errors";
import type { Bridge } from "@/lib/api/types";
import { keyChangeUnfinished } from "@/lib/bridges/key-change";
import { bridgeLabelProblem, cleanBridgeLabel } from "@/lib/bridges/label";
import { BRIDGE_PACKAGE } from "@/lib/bridges/setup";
import { newerBridgeThan } from "@/lib/bridges/version";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import { relativeTime } from "@/lib/format/datetime";
import { keyChangeWarning } from "@/lib/proposals/key-change";
import { useUndoLostOnKeyChange } from "@/lib/proposals/pending-count";
import { transport } from "@/lib/transport";
import { createArmedAction } from "@/lib/ui/armed-action";
import { onPageReturn } from "@/lib/ui/page-return";
import { ConnectAgentGuide } from "./ConnectAgentGuide";
import { CopyUpdatePrompt } from "./CopyUpdatePrompt";
import { ResecureSharing } from "./ResecureSharing";
import { SettingMessage, SettingsCard } from "./SettingsCard";

/**
 * Settings → Agents → Bridges: how to connect one, and the ones connected,
 * each of which can be renamed in place.
 *
 * Disconnecting a bridge also rotates the shared key, so the bridge cannot
 * read anything written after, even with what it already holds. That takes a
 * moment on a large vault, which the pending state covers.
 */
export function BridgesCard() {
  const [bridges, { refetch, mutate }] = createResource(() => transport.bridges.list(), {
    storage: keepRowsAcrossReloads,
  });
  // Disconnecting changes the shared key: Confirm says what that does to Undo.
  const undoLost = useUndoLostOnKeyChange();
  const disconnect = createArmedAction(async (bridgeId) => {
    try {
      await transport.bridges.revoke(bridgeId);
    } catch (err) {
      keyChangeUnfinished();
      throw err;
    } finally {
      // A failure can leave it "not confirmed", which the row has to show.
      await refetch();
    }
  }, "Couldn't disconnect the bridge.");
  // Only read `.latest` once it holds a value: on an errored resource it
  // rethrows, which would take the whole Settings page down with this card.
  const loaded = () => bridges.state === "ready" || bridges.state === "refreshing";
  const listed = () => (loaded() ? (bridges.latest ?? []) : []);
  const active = () => listed().filter((b) => b.revoked_at === null);
  const outdated = () => active().some((b) => newerBridgeThan(b.client_version) !== null);
  // Back from updating a bridge. Only its version and last use are taken, so a
  // slow read cannot bring back a bridge disconnected meanwhile, and a failed
  // one leaves the list, and a rename open in it, as they are.
  onPageReturn(outdated, () => {
    transport.bridges.list().then(
      (list) => {
        const read = new Map(list.map((b) => [b.bridge_id, b]));
        mutate((held) =>
          held?.map((b) => {
            const now = read.get(b.bridge_id);
            return now
              ? { ...b, client_version: now.client_version, last_used_at: now.last_used_at }
              : b;
          }),
        );
      },
      () => {},
    );
  });
  // A disconnected bridge stays listed, revoked: the Re-secure panel drops it.
  const disconnected = createMemo<ReadonlySet<string>>(
    () => new Set(listed().flatMap((b) => (b.revoked_at === null ? [] : [b.bridge_id]))),
  );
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
      id="bridges"
      class="scroll-mt-6"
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
              {/* "Yet" only while none ever was. */}
              {listed().length > 0 ? "No bridges connected." : "No bridges connected yet."}
            </p>
          }
        >
          <Show when={outdated()}>
            <div class="flex flex-wrap items-center gap-3">
              <CopyUpdatePrompt />
              <span class="font-sans text-caption text-fg-secondary">
                Paste this into each agent whose bridge is out of date.
              </span>
            </div>
          </Show>
          <ul class="flex flex-col list-none pl-0 m-0" data-testid="bridges-list">
            <For each={active()}>
              {(bridge) => (
                <BridgeRow
                  bridge={bridge}
                  action={disconnect}
                  armedWarning={keyChangeWarning("Disconnecting", undoLost())}
                  onRenamed={(renamed) => {
                    // Shown at once; the reload confirms it.
                    mutate((list) =>
                      list?.map((b) =>
                        b.bridge_id === renamed.bridge_id ? { ...b, label: renamed.label } : b,
                      ),
                    );
                    void refetch();
                  }}
                />
              )}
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
      <ResecureSharing onDone={refetch} disconnected={disconnected()} />
    </SettingsCard>
  );
}

/**
 * The list as a store reconciled by bridge id, so a reload updates each row in
 * place rather than handing `<For>` new objects: a row, and a rename open in
 * it, survives a reload caused by anything else on the card.
 */
function keepRowsAcrossReloads(
  init: ReadonlyArray<Bridge> | undefined,
): [Accessor<ReadonlyArray<Bridge> | undefined>, Setter<ReadonlyArray<Bridge> | undefined>] {
  const [store, setStore] = createStore<{ list: ReadonlyArray<Bridge> | undefined }>({
    list: init,
  });
  const set = ((next: unknown) => {
    const value = typeof next === "function" ? next(store.list) : next;
    setStore("list", reconcile(value, { key: "bridge_id" }));
    return store.list;
  }) as Setter<ReadonlyArray<Bridge> | undefined>;
  return [() => store.list, set];
}

function BridgeRow(props: {
  readonly bridge: Bridge;
  readonly action: ReturnType<typeof createArmedAction>;
  /** Said under the row while its Disconnect asks to be confirmed. */
  readonly armedWarning: string | null;
  readonly onRenamed: (renamed: Bridge) => void;
}) {
  const id = () => props.bridge.bridge_id;
  const [renaming, setRenaming] = createSignal(false);
  let renameButton: HTMLButtonElement | undefined;
  // The form is gone once it closes, so focus goes back where it came from.
  const closeRename = () => {
    setRenaming(false);
    renameButton?.focus();
  };
  return (
    <li class="flex flex-col items-stretch gap-4 py-3 first:pt-0 last:pb-0 border-b border-hairline-3 last:border-b-0 sm:flex-row sm:items-center sm:justify-between">
      <div class="flex flex-col gap-1 min-w-0 sm:flex-1">
        <Show
          when={renaming()}
          fallback={<span class="font-sans text-ui text-fg truncate">{props.bridge.label}</span>}
        >
          <RenameBridge
            bridge={props.bridge}
            onDone={(renamed) => {
              props.onRenamed(renamed);
              closeRename();
            }}
            onCancel={closeRename}
          />
        </Show>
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
        <Show when={props.action.armedId() === id() && props.armedWarning}>
          {(warning) => (
            <span class="font-sans text-caption text-warning" role="status">
              {warning()}
            </span>
          )}
        </Show>
      </div>
      {/* Hidden while renaming, so the field has the row's width. */}
      <Show when={!renaming()}>
        <div class="flex items-center justify-end gap-2 shrink-0 sm:justify-start">
          <Button
            variant="secondary"
            size="sm"
            // Opening it would hide a disconnect under way.
            disabled={props.action.pendingId() === id()}
            onClick={() => setRenaming(true)}
            ref={renameButton}
          >
            Rename
          </Button>
          <ArmedButton
            action={props.action}
            id={id()}
            label={props.bridge.revoke_unconfirmed ? "Retry" : "Disconnect"}
            armedLabel="Confirm"
            pendingLabel="Disconnecting…"
          />
        </div>
      </Show>
    </li>
  );
}

/**
 * A bridge's name as a field, saved on Enter or Save and left as it was on
 * Escape or Cancel. The name is plain text the server keeps, so a rename seals
 * nothing and needs no key.
 */
function RenameBridge(props: {
  readonly bridge: Bridge;
  readonly onDone: (renamed: Bridge) => void;
  readonly onCancel: () => void;
}) {
  const [name, setName] = createSignal(props.bridge.label);
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const problem = () => bridgeLabelProblem(name());
  let field: HTMLInputElement | undefined;
  // Selected, so typing a new name replaces the old one.
  onMount(() => {
    field?.focus();
    field?.select();
  });

  async function save() {
    const label = cleanBridgeLabel(name());
    if (label === null || saving()) return;
    setSaving(true);
    setError(null);
    try {
      props.onDone(await transport.bridges.rename(props.bridge.bridge_id, label));
      return;
    } catch (err) {
      const why = errorText(err, "");
      setError(why ? `Couldn't rename the bridge: ${why}` : "Couldn't rename the bridge.");
    } finally {
      setSaving(false);
    }
    // The field was disabled while saving, which drops focus; give it back.
    field?.focus();
  }

  return (
    <form
      class="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <BridgeNameField
        value={name()}
        onValue={setName}
        announce
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            props.onCancel();
          }
        }}
        disabled={saving()}
        aria-label={`Name for ${props.bridge.label}`}
        ref={field}
        beside={
          <>
            <Button
              type="submit"
              variant="secondary"
              size="sm"
              disabled={saving() || problem() !== null}
            >
              {saving() ? "Saving…" : "Save"}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={saving()}
              onClick={props.onCancel}
            >
              Cancel
            </Button>
          </>
        }
      />
      <Show when={error()}>{(msg) => <SettingMessage tone="error">{msg()}</SettingMessage>}</Show>
    </form>
  );
}
