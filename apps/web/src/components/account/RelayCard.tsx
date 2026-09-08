import { createResource, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
import { transport } from "@/lib/transport";
import type { RelayStatus } from "@/lib/transport/types";

/**
 * Settings → the always-on relay.
 *
 * The card that answers "what has left my machine, and when did it last
 * come back". Enabling is deliberate: a relay URL and the account's
 * provision credential, used exactly once to register this machine's
 * pairing. What the relay can ever hold is the shared set -- the folders
 * listed right here -- and nothing is shared by default.
 */
export function RelayCard() {
  const [status, { refetch }] = createResource(() => transport.relay.status());
  const [url, setUrl] = createSignal("");
  const [credential, setCredential] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [message, setMessage] = createSignal<string | null>(null);

  const show = (s: RelayStatus) => {
    setMessage(null);
    setCredential("");
    void refetch();
    return s;
  };

  async function enable() {
    const relayUrl = url().trim();
    const cred = credential().trim();
    if (!relayUrl || !cred) return;
    setBusy(true);
    try {
      await show(await transport.relay.provision(relayUrl, cred));
      setMessage("Connected. This machine's pairing is registered with the relay.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function push() {
    setBusy(true);
    try {
      const result = await transport.relay.push();
      setMessage(
        `Pushed ${result.pushed} note${result.pushed === 1 ? "" : "s"} as of ${result.as_of}.`,
      );
      void refetch();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function pull() {
    setBusy(true);
    try {
      const result = await transport.relay.pull();
      setMessage(
        result.received === 0
          ? "Nothing waiting. The queue is current."
          : `Collected ${result.ingested} proposal${result.ingested === 1 ? "" : "s"} into the review queue.`,
      );
      void refetch();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    try {
      await transport.relay.disable();
      await show(await transport.relay.status());
      setMessage("Disabled. This machine no longer talks to the relay.");
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const fmt = (ts: string | null) => (ts ? new Date(ts).toLocaleString() : "never");

  return (
    <Card>
      <div class="flex flex-col gap-4">
        <div>
          <p class="font-serif text-[20px] mb-1">Always-on relay</p>
          <p class="font-sans text-caption text-fg-secondary">
            Lets agents read the folders you shared and propose while your computer is off. Only
            shared folders ever leave this machine -- nothing is shared by default -- and the relay
            serves them as of your last push.
          </p>
        </div>

        <Show
          when={status()?.enabled}
          fallback={
            <div class="flex flex-col gap-3">
              <label for="relay-url" class="eyebrow-label">
                Relay URL
              </label>
              <Input
                id="relay-url"
                value={url()}
                onInput={(e) => setUrl((e.currentTarget as HTMLInputElement).value)}
                placeholder="https://relay.example.com"
              />
              <label for="relay-credential" class="eyebrow-label">
                Provision credential
              </label>
              <Input
                id="relay-credential"
                value={credential()}
                onInput={(e) => setCredential((e.currentTarget as HTMLInputElement).value)}
                placeholder="shown once by the relay's operator"
                type="password"
              />
              <div>
                <Button onClick={enable} disabled={busy()}>
                  Enable the relay
                </Button>
              </div>
            </div>
          }
        >
          <div class="flex flex-col gap-2 font-mono text-caption">
            <span>Relay: {status()?.url}</span>
            <span>Pairing: {status()?.pairing_id}</span>
            <span>Last push: {fmt(status()?.last_push_at ?? null)}</span>
            <span>Last pull: {fmt(status()?.last_pull_at ?? null)}</span>
          </div>

          <div class="flex flex-col gap-1">
            <span class="eyebrow-label">What agents can see</span>
            <Show
              when={(status()?.shared_folders.length ?? 0) > 0}
              fallback={
                <p class="font-sans text-caption text-fg-secondary">
                  Nothing is shared yet. Share a folder to send it on the next push; agents can
                  still propose into it either way.
                </p>
              }
            >
              <ul class="list-disc pl-5 font-mono text-caption">
                <For each={status()?.shared_folders}>{(folder) => <li>{folder}</li>}</For>
              </ul>
            </Show>
          </div>

          <div class="flex gap-3">
            <Button onClick={push} disabled={busy()}>
              Push now
            </Button>
            <Button onClick={pull} disabled={busy()}>
              Pull now
            </Button>
          </div>

          <div>
            <Button variant="ghost" onClick={disable} disabled={busy()}>
              Disable the relay
            </Button>
          </div>
        </Show>

        <Show when={message()}>
          <p class="font-sans text-caption text-fg-secondary">{message()}</p>
        </Show>
      </div>
    </Card>
  );
}
