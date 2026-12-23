import { createEffect, createResource, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { errorText } from "@/lib/api/errors";
import { keyChangeWarning } from "@/lib/proposals/key-change";
import { useUndoLostOnKeyChange } from "@/lib/proposals/pending-count";
import { transport } from "@/lib/transport";
import { RECORD_WAITING_MESSAGE } from "@/lib/transport/sealed-vault";
import type { ResecureChoice } from "@/lib/transport/types";
import { SettingMessage } from "./SettingsCard";

/**
 * Settings, Agents, Bridges: the way out when the server is behind this device, or
 * when the person suspects it. They say which bridges stay. Each is shown with the
 * fingerprint from this device's own list, and one this device did not approve can
 * only be disconnected.
 */
export function ResecureSharing(props: { readonly onDone: () => unknown }) {
  const [blocked, { refetch }] = createResource(() => transport.bridges.sharingBlocked());
  const [choices, setChoices] = createSignal<ReadonlyArray<ResecureChoice> | null>(null);
  const [dropped, setDropped] = createSignal<ReadonlySet<string>>(new Set());
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [done, setDone] = createSignal(false);
  const state = () => (blocked.state === "ready" ? blocked() : null);
  const undoLost = useUndoLostOnKeyChange();
  const warning = () => keyChangeWarning("Re-securing", undoLost());
  // The last warning shown since the panel opened. When another tab settles
  // the waiting proposals the warning goes, but its line keeps its room, so
  // Re-secure now does not jump up under the pointer.
  const [shownWarning, setShownWarning] = createSignal<string | null>(null);
  createEffect(() => {
    const text = warning();
    if (text) setShownWarning(text);
  });

  async function open() {
    setError(null);
    setDone(false);
    setShownWarning(warning());
    try {
      setDropped(new Set<string>());
      setChoices(await transport.bridges.resecureChoices());
    } catch (err) {
      setError(errorText(err, "Couldn't read your bridges."));
    }
  }

  function toggle(id: string) {
    const next = new Set(dropped());
    if (!next.delete(id)) next.add(id);
    setDropped(next);
  }

  async function confirm() {
    const list = choices() ?? [];
    setPending(true);
    setError(null);
    try {
      await transport.bridges.resecure(
        list.filter((c) => c.pinned && !dropped().has(c.bridge_id)).map((c) => c.bridge_id),
      );
      setChoices(null);
      setDone(true);
    } catch (err) {
      setError(errorText(err, "Couldn't re-secure sharing."));
    } finally {
      setPending(false);
      void refetch();
      void props.onDone();
    }
  }

  return (
    <div class="flex flex-col gap-2 pt-3" data-testid="resecure-sharing">
      <Show when={state() === "older_key"}>
        <SettingMessage tone="error">
          The server sent older sharing settings than this device has seen. Nothing new is shared
          from this page until you re-secure sharing. Private notes keep working.
        </SettingMessage>
      </Show>
      <Show when={state() === "no_record"}>
        <SettingMessage tone="error">
          This device cannot keep its sharing record in browser storage, so nothing new is shared
          from this page. Private notes keep working.
        </SettingMessage>
      </Show>
      <Show when={state() === "record_waiting"}>
        <SettingMessage tone="error">{RECORD_WAITING_MESSAGE}</SettingMessage>
      </Show>
      <Show
        when={choices()}
        fallback={
          <div>
            <Button variant="ghost" size="sm" onClick={open}>
              Re-secure sharing
            </Button>
          </div>
        }
      >
        {(list) => (
          <>
            <p class="m-0 font-sans text-ui text-fg-secondary">
              This moves your shared notes to a new key, and only the bridges you keep are given it.
              Check each fingerprint against the bridge. A bridge you do not keep is disconnected.
              Folder sharing goes back to what this device last saw, so check it afterwards. A
              private note stays private.
            </p>
            <Show when={warning() ?? shownWarning()}>
              {(text) => (
                <p
                  class="m-0 font-sans text-ui text-warning"
                  classList={{ invisible: !warning() }}
                  aria-hidden={warning() ? undefined : "true"}
                >
                  {text()}
                </p>
              )}
            </Show>
            <ul class="flex flex-col gap-1 list-none pl-0 m-0">
              <For each={list()}>
                {(choice) => (
                  <li class="flex items-center gap-2 font-sans text-ui text-fg">
                    <input
                      type="checkbox"
                      checked={choice.pinned && !dropped().has(choice.bridge_id)}
                      disabled={!choice.pinned}
                      aria-label={`Keep ${choice.label}`}
                      onChange={() => toggle(choice.bridge_id)}
                    />
                    <span class="truncate">{choice.label}</span>
                    <span class="font-mono text-caption text-fg-tertiary">
                      {choice.fingerprint}
                    </span>
                    <Show when={!choice.pinned}>
                      <span class="font-sans text-caption text-fg-secondary">
                        Not approved on this device. It will be disconnected.
                      </span>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
            <div class="flex gap-2">
              <Button variant="danger" size="sm" disabled={pending()} onClick={confirm}>
                {pending() ? "Re-securing…" : "Re-secure now"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={pending()}
                onClick={() => setChoices(null)}
              >
                Cancel
              </Button>
            </div>
          </>
        )}
      </Show>
      <Show when={done()}>
        <SettingMessage tone="status">Sharing is re-secured under a new key.</SettingMessage>
      </Show>
      <Show when={error()}>{(msg) => <SettingMessage tone="error">{msg()}</SettingMessage>}</Show>
    </div>
  );
}
