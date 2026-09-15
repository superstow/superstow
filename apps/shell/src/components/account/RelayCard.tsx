import { createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
import { transport } from "@/lib/transport";
import type { RelayStatus } from "@/lib/transport/types";

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** The OAuth door lives on the relay URL the desktop provisioned. */
export function oauthConnectorUrl(relayUrl: string): string {
  return `${trimSlash(relayUrl)}/mcp`;
}

/**
 * The pairing-bearer door. Hosted relays serve it on a sibling
 * `bearer.` hostname so OAuth discovery is not visible on the same
 * origin; anything else keeps the provisioned origin.
 */
export function bearerConnectorUrl(relayUrl: string): string {
  try {
    const parsed = new URL(relayUrl);
    if (parsed.hostname.startsWith("mcp.")) {
      parsed.hostname = `bearer.${parsed.hostname.slice("mcp.".length)}`;
    }
    return `${parsed.origin}/bearer/mcp`;
  } catch {
    return `${trimSlash(relayUrl)}/bearer/mcp`;
  }
}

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

  /// Every action on this card is the same shape: say it is busy, do the
  /// thing, say what happened (or what went wrong), stop being busy. The
  /// actions differ only in what they do and what they say.
  async function run(what: () => Promise<string>) {
    setBusy(true);
    try {
      setMessage(await what());
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const enable = () =>
    run(async () => {
      const relayUrl = url().trim();
      const cred = credential().trim();
      if (!relayUrl || !cred) return "A relay URL and a provision credential are both needed.";
      await transport.relay.provision(relayUrl, cred);
      show(await transport.relay.status());
      return "Connected. This machine's pairing is registered with the relay.";
    });

  const push = () =>
    run(async () => {
      const result = await transport.relay.push();
      void refetch();
      return `Pushed ${result.pushed} note${result.pushed === 1 ? "" : "s"} as of ${result.as_of}.`;
    });

  const pull = () =>
    run(async () => {
      const result = await transport.relay.pull();
      void refetch();
      return result.received === 0
        ? "Nothing waiting. The queue is current."
        : `Collected ${result.ingested} proposal${result.ingested === 1 ? "" : "s"} into the review queue.`;
    });

  const disable = () =>
    run(async () => {
      const result = await transport.relay.disable();
      show(await transport.relay.status());
      return result.relay_reached
        ? "Disabled. The relay's copy of your shared folders has been deleted."
        : "Disabled. The relay could not be reached to delete its copy -- it keeps serving the last pushed set until this machine reconnects or the relay's operator purges it.";
    });

  const fmt = (ts: string | null) => (ts ? new Date(ts).toLocaleString() : "never");

  /**
   * A value the user is meant to paste elsewhere, with a copy action. The
   * token variant is masked by default -- it is re-readable from the
   * connection file, so this is shoulder-surfing defence, not a one-shot
   * reveal -- and Show/Hide sits beside Copy.
   */
  function CopyValue(props: { value: string; masked?: boolean }) {
    const [revealed, setRevealed] = createSignal(false);
    const [copied, setCopied] = createSignal(false);
    let timer: ReturnType<typeof setTimeout> | null = null;

    onCleanup(() => {
      if (timer) clearTimeout(timer);
    });

    const copy = async () => {
      try {
        await navigator.clipboard.writeText(props.value);
        setCopied(true);
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          setCopied(false);
          timer = null;
        }, 1500);
      } catch {
        // Best-effort -- the value stays selectable in the field.
      }
    };

    return (
      <div class="flex items-center gap-2">
        <Input
          type={props.masked && !revealed() ? "password" : "text"}
          readonly
          value={props.value}
        />
        <Show when={props.masked}>
          <Button variant="ghost" onClick={() => setRevealed(!revealed())}>
            {revealed() ? "Hide" : "Show"}
          </Button>
        </Show>
        <Button variant="ghost" onClick={copy}>
          {copied() ? "Copied" : "Copy"}
        </Button>
      </div>
    );
  }

  return (
    <Card>
      <div class="flex flex-col gap-4">
        <div>
          <p class="font-serif text-[20px] mb-1">Always-on relay</p>
          <p class="font-sans text-caption text-fg-secondary">
            Lets agents read the folders you shared and propose while your computer is off. Run your
            own relay -- the server is free software -- or subscribe and use remstow's hosted relay.
            Only shared folders ever leave this machine -- nothing is shared by default -- and the
            relay serves them as of your last push. Re-enabling keeps the folders you already
            shared; they are sent on the next push. You do not have to share them again.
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
                placeholder="https://mcp.remstow.com"
              />
              <label for="relay-credential" class="eyebrow-label">
                Provision credential
              </label>
              <Input
                id="relay-credential"
                value={credential()}
                onInput={(e) => setCredential((e.currentTarget as HTMLInputElement).value)}
                placeholder="shown once when your relay is set up"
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

          <div class="flex flex-col gap-3">
            <span class="eyebrow-label">Connect an agent</span>
            <p class="font-sans text-caption text-fg-secondary">
              The relay supports OAuth and a pairing bearer. Depending on your client, choose one.
            </p>
            <div class="flex flex-col gap-1">
              <p class="font-sans text-caption text-fg-secondary">
                OAuth -- add a custom connector with this URL. The client signs in itself.
              </p>
              <CopyValue value={oauthConnectorUrl(status()?.url ?? "")} />
            </div>
            <div class="flex flex-col gap-1">
              <p class="font-sans text-caption text-fg-secondary">
                Bearer -- this URL plus a request header named Authorization whose value is Bearer,
                a space, then the token.
              </p>
              <CopyValue value={bearerConnectorUrl(status()?.url ?? "")} />
              <CopyValue value={status()?.bearer ?? ""} masked />
            </div>
            <p class="font-sans text-caption text-fg-tertiary">
              One pairing serves every agent. It is listed under MCP clients -- revoking it
              disconnects them all.
            </p>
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
