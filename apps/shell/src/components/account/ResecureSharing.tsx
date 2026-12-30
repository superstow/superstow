import { createEffect, createMemo, createResource, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { errorText } from "@/lib/api/errors";
import { keyChangeWarning } from "@/lib/proposals/key-change";
import { useUndoLostOnKeyChange } from "@/lib/proposals/pending-count";
import { transport } from "@/lib/transport";
import { RECORD_WAITING_MESSAGE } from "@/lib/transport/sealed-vault";
import type { ResecureChoice } from "@/lib/transport/types";
import { SettingMessage } from "./SettingsCard";

/** The longest warning likely, sizing the room the real one takes. */
const WARNING_ROOM = keyChangeWarning("Re-securing", 99);
/** Both in one grid cell, so the cell is as tall as the taller. */
const STACKED = { "grid-area": "1 / 1" } as const;

/**
 * Settings, Agents, Bridges: the way out when the server is behind this device, or
 * when the person suspects it. They say which bridges stay. Each is shown with the
 * fingerprint from this device's own list, and one this device did not approve can
 * only be disconnected.
 */
export function ResecureSharing(props: {
  readonly onDone: () => unknown;
  /** Bridges disconnected since the list was read, which are no longer a choice. */
  readonly disconnected: ReadonlySet<string>;
}) {
  const [blocked, { refetch }] = createResource(() => transport.bridges.sharingBlocked());
  const [read, setChoices] = createSignal<ReadonlyArray<ResecureChoice> | null>(null);
  // What the panel was opened with, less any bridge disconnected since.
  const choices = createMemo(
    () => read()?.filter((c) => !props.disconnected.has(c.bridge_id)) ?? null,
  );
  // Disconnecting the last bridge it listed closes it: the disconnect already
  // moved the shared key, so there is nothing left to choose. Opened with none
  // (to get out of a blocked state), it stays open.
  createEffect(() => {
    if ((read()?.length ?? 0) > 0 && choices()?.length === 0) setChoices(null);
  });
  const [dropped, setDropped] = createSignal<ReadonlySet<string>>(new Set());
  const [pending, setPending] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [done, setDone] = createSignal(false);
  const state = () => (blocked.state === "ready" ? blocked() : null);
  const undoLost = useUndoLostOnKeyChange();
  const warning = () => keyChangeWarning("Re-securing", undoLost());

  async function open() {
    setError(null);
    setDone(false);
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
            <Button variant="secondary" size="sm" onClick={open}>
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
            {/* The warning's room is held while the panel is open, so Re-secure
                now stays put as proposals arrive or are settled elsewhere. */}
            <div class="grid">
              <p class="m-0 font-sans text-ui invisible" style={STACKED} aria-hidden="true">
                {WARNING_ROOM}
              </p>
              <Show when={warning()}>
                {(text) => (
                  <p class="m-0 font-sans text-ui text-warning" style={STACKED}>
                    {text()}
                  </p>
                )}
              </Show>
            </div>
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
                variant="secondary"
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
