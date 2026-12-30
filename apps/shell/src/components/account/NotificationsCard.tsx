import {
  createEffect,
  createSignal,
  For,
  type JSX,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Disclosure } from "@/components/primitives/Disclosure";
import { Toggle } from "@/components/primitives/Toggle";
import type { PushStatus } from "@/lib/api/types";
import {
  type PushSupport,
  pushPermission,
  pushSupport,
  savePushSwitches,
  setPushOnHere,
  turnOffPush,
  turnOnPush,
} from "@/lib/push/push";
import { accountId } from "@/lib/session/store";
import { transport } from "@/lib/transport";
import { InAppNotices } from "./InAppNotices";
import { SettingMessage, SettingRow, SettingsCard } from "./SettingsCard";

const HOME_SCREEN_ONLY =
  "On iPhone and iPad, notifications work only in Superstow added to your Home Screen (iOS 16.4 or later). In Safari, tap Share, then Add to Home Screen, open Superstow from there and turn this on.";
const UNSUPPORTED =
  "This browser cannot show notifications from Superstow. The bell in the top bar still shows what agents did while the app is open.";
const BLOCKED =
  "Notifications are blocked for Superstow in this browser's settings. Allow them there, then come back.";
const FAILED =
  "This browser could not set up notifications. If it has a setting for push messaging, turn it on and try again.";
const NO_PUSH_SERVICE =
  "This browser could not set up notifications. If it has a setting for push messaging (some privacy-focused browsers turn it off), turn it on and try again. If not, it could not reach its push service: try again later, or try another browser.";
const NOT_ON_SERVER = "Notifications are not set up on this server.";

/** Where notifications work, for the major browsers and systems. */
const WHERE_THEY_WORK: readonly string[] = [
  "Chrome and Edge on a computer: installed or in a tab, while the browser is running.",
  "Safari on Mac (macOS Sonoma or later): File > Add to Dock, then turn this on in that app. It works with Safari closed.",
  "Firefox: in a tab. It cannot install Superstow on a Mac.",
  "iPhone and iPad: Share > Add to Home Screen, then turn this on in the Home Screen app.",
  "Mac: System Settings > Notifications must allow the browser or the installed app. Focus silences them.",
  "Windows: Settings > System > Notifications must allow the browser. Do not disturb silences them.",
  "Some privacy-focused browsers turn off push entirely.",
];

type Outcome = { readonly tone: "error" | "status"; readonly text: string } | null;

/**
 * Settings, Preferences, Notifications: what agents did, and that a newer
 * bridge version is out, told in two places.
 * In the app is the bell in the top bar; on this device is Web Push, which
 * reaches the person with Superstow closed.
 */
export function NotificationsCard() {
  return (
    <SettingsCard
      title="Notifications"
      description={
        <>
          What agents did, and when a bridge is out of date, told in two places. A notification
          about agents names the agent's bridge and a count, never anything from a note.
        </>
      }
      id="notifications"
      data-testid="notifications-card"
    >
      <CardPart title="In the app">
        <InAppNotices />
      </CardPart>
      <CardPart title="On this device, even with Superstow closed">
        <DevicePush />
      </CardPart>
    </SettingsCard>
  );
}

/** One titled part of the card, under a hairline from the part above. */
function CardPart(props: { readonly title: string; readonly children: JSX.Element }) {
  return (
    <section
      aria-label={props.title}
      class="flex flex-col gap-3 pt-4 first:pt-0 border-t border-hairline-3 first:border-t-0"
    >
      <h4 class="m-0 font-sans font-medium text-ui text-fg">{props.title}</h4>
      {props.children}
    </section>
  );
}

/**
 * Web Push for this device. It is asked for only by the Turn on button, never
 * on load. While on, two switches say which agent work notifies, and the server
 * holds them with this device's subscription, since it decides what to send.
 */
function DevicePush() {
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
    // Read even where this browser cannot turn them on: whether the server
    // sends any decides if the hints below are worth showing.
    transport.push.status().then(setStatus, () => {
      if (found === "supported") {
        setOutcome({ tone: "error", text: "Could not check notifications. Reload to try again." });
      }
    });
  });

  const on = () => status()?.subscribed === true && permission() === "granted";

  // For the in-app part: false only where notifications could be turned on
  // here and are not (an iPhone in Safari counts: this card says how), null
  // where there is nothing to set up or that is not yet known.
  createEffect(() => {
    const found = support();
    if (found === null || found === "unsupported" || !status()?.available) setPushOnHere(null);
    else if (found === "home-screen-only") setPushOnHere(false);
    else setPushOnHere(on());
  });
  onCleanup(() => setPushOnHere(null));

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
      case "no-push-service":
        setOutcome({ tone: "error", text: NO_PUSH_SERVICE });
        break;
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
    <>
      <p class="m-0 font-sans text-caption text-fg-tertiary">
        A notification from this device's system when an agent sends something for review or saves
        to a trusted note, and once when a newer bridge is out. Each device is set up on its own,
        and stops when it signs out.
      </p>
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
                    variant="secondary"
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
      <Show when={status()?.available}>
        <Disclosure label="Where notifications work">
          <ul class="m-0 mt-2 pl-4 list-disc flex flex-col gap-1">
            <For each={WHERE_THEY_WORK}>{(line) => <li>{line}</li>}</For>
          </ul>
        </Disclosure>
      </Show>
    </>
  );
}

function Explain(props: { readonly children: JSX.Element }) {
  return <p class="m-0 font-sans text-ui text-fg-secondary">{props.children}</p>;
}
