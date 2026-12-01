import { createSignal, type JSX, Match, onMount, Show, Switch } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Toggle } from "@/components/primitives/Toggle";
import type { PushStatus } from "@/lib/api/types";
import {
  type PushSupport,
  pushPermission,
  pushSupport,
  savePushSwitches,
  turnOffPush,
  turnOnPush,
} from "@/lib/push/push";
import { accountId } from "@/lib/session/store";
import { transport } from "@/lib/transport";
import { SettingMessage, SettingRow, SettingsCard } from "./SettingsCard";

const HOME_SCREEN_ONLY =
  "On iPhone and iPad, notifications work only in Superstow added to your Home Screen (iOS 16.4 or later). In Safari, tap Share, then Add to Home Screen, open Superstow from there and turn this on.";
const UNSUPPORTED =
  "This browser cannot show notifications from Superstow. The bell in the top bar still shows what agents did while the app is open.";
const BLOCKED =
  "Notifications are blocked for Superstow in this browser's settings. Allow them there, then come back.";
const FAILED =
  "This browser could not set up notifications. If it has a setting for push messaging, turn it on and try again.";
const NOT_ON_SERVER = "Notifications are not set up on this server.";

type Outcome = { readonly tone: "error" | "status"; readonly text: string } | null;

/**
 * Settings, Preferences, Notifications: Web Push for this device. It is asked
 * for only by the Turn on button, never on load. While on, two switches say
 * which agent work notifies, and the server holds them with this device's
 * subscription, since it decides what to send.
 */
export function NotificationsCard() {
  // Read once mounted: the server render has no browser to ask.
  const [support, setSupport] = createSignal<PushSupport | null>(null);
  const [permission, setPermission] = createSignal<NotificationPermission>("default");
  const [status, setStatus] = createSignal<PushStatus | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [outcome, setOutcome] = createSignal<Outcome>(null);

  onMount(() => {
    const found = pushSupport();
    setSupport(found);
    setPermission(pushPermission());
    if (found !== "supported") return;
    transport.push
      .status()
      .then(setStatus, () =>
        setOutcome({ tone: "error", text: "Could not check notifications. Reload to try again." }),
      );
  });

  const on = () => status()?.subscribed === true && permission() === "granted";

  async function turnOn(current: PushStatus) {
    const account = accountId();
    if (!account) return;
    setBusy(true);
    setOutcome(null);
    const result = await turnOnPush(account, current);
    setPermission(pushPermission());
    switch (result) {
      case "on":
        setStatus({ ...current, subscribed: true, waiting: true, landed: true });
        break;
      case "updating":
        setOutcome({ tone: "status", text: "Updating Superstow first. It reloads in a moment." });
        return; // stays busy until the reload
      case "failed":
        setOutcome({ tone: "error", text: FAILED });
        break;
      case "unavailable":
        setStatus({ ...current, available: false });
        break;
      case "denied":
      case "dismissed":
        break;
    }
    setBusy(false);
  }

  async function turnOff() {
    setBusy(true);
    setOutcome(null);
    await turnOffPush();
    setStatus((s) => (s ? { ...s, subscribed: false } : s));
    setBusy(false);
  }

  async function sendTest() {
    setOutcome(null);
    try {
      await transport.push.test();
      setOutcome({ tone: "status", text: "Sent. It should arrive in a few seconds." });
    } catch {
      setOutcome({ tone: "error", text: "Could not send a test just now. Try again shortly." });
    }
  }

  async function setSwitch(which: "waiting" | "landed", value: boolean) {
    const before = status();
    if (!before) return;
    const next = { ...before, [which]: value };
    setStatus(next);
    setOutcome(null);
    try {
      setStatus(await savePushSwitches(next.waiting, next.landed));
    } catch {
      setStatus(before);
      setOutcome({ tone: "error", text: "Could not save that. Try again." });
    }
  }

  return (
    <SettingsCard
      title="Notifications"
      description={
        <>
          A notification on this device, even with Superstow closed, when an agent sends something
          for review or saves to a trusted note. It names the agent's bridge and a count, never
          anything from a note. Each device is set up on its own, and stops when it signs out.
        </>
      }
      data-testid="notifications-card"
    >
      <Switch>
        <Match when={support() === "home-screen-only"}>
          <Explain>{HOME_SCREEN_ONLY}</Explain>
        </Match>
        <Match when={support() === "unsupported"}>
          <Explain>{UNSUPPORTED}</Explain>
        </Match>
        <Match when={status()?.available === false}>
          <Explain>{NOT_ON_SERVER}</Explain>
        </Match>
        <Match when={permission() === "denied"}>
          <Explain>{BLOCKED}</Explain>
        </Match>
        <Match when={on() && status()}>
          {(current) => (
            <>
              <div class="flex flex-wrap items-center justify-between gap-3">
                <p class="m-0 font-sans text-ui text-fg">On for this device</p>
                <div class="flex flex-wrap gap-2">
                  <Button variant="secondary" size="sm" onClick={() => void sendTest()}>
                    Send a test
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy()}
                    onClick={() => void turnOff()}
                  >
                    Turn off
                  </Button>
                </div>
              </div>
              <div>
                <SettingRow label={<span aria-hidden="true">Waiting for review</span>}>
                  <Toggle
                    checked={current().waiting}
                    onChange={(v) => void setSwitch("waiting", v)}
                    ariaLabel="Waiting for review"
                  />
                </SettingRow>
                <SettingRow label={<span aria-hidden="true">Saved without review</span>}>
                  <Toggle
                    checked={current().landed}
                    onChange={(v) => void setSwitch("landed", v)}
                    ariaLabel="Saved without review"
                  />
                </SettingRow>
              </div>
              <p class="m-0 font-sans text-caption text-fg-tertiary">
                Agents save without review only with paid time, or on a server without plans.
              </p>
            </>
          )}
        </Match>
        <Match when={status()}>
          {(current) => (
            <div>
              <Button
                variant="secondary"
                size="sm"
                disabled={busy()}
                onClick={() => void turnOn(current())}
              >
                Turn on for this device
              </Button>
            </div>
          )}
        </Match>
      </Switch>
      <Show when={outcome()}>
        {(o) => <SettingMessage tone={o().tone}>{o().text}</SettingMessage>}
      </Show>
    </SettingsCard>
  );
}

function Explain(props: { readonly children: JSX.Element }) {
  return <p class="m-0 font-sans text-ui text-fg-secondary">{props.children}</p>;
}
