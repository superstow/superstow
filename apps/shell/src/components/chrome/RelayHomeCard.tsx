import { A } from "@solidjs/router";
import { createResource, Match, Show, Switch } from "solid-js";
import { Card } from "@/components/primitives/Card";
import { transport } from "@/lib/transport";

/**
 * The relay, on the homepage, beside the surfaces.
 *
 * The relay is the thing remstow sells, and it lived only inside Settings, so
 * someone could open the app and never learn the main thing it does. This
 * summarises and deep-links; the controls stay in Settings rather than being
 * duplicated here.
 *
 * Two states, because they answer different questions. Not enabled: what is
 * this and what would it cost. Enabled: what is shared, what is connected, and
 * how fresh that is. The freshness line is not decoration -- the relay is a
 * mirror served as of the last push, so a card that implied "live" would be
 * lying about the posture the whole design rests on.
 */
export function RelayHomeCard() {
  const [status] = createResource(() => transport.relay.status());
  const [pairings] = createResource(() => transport.pairings.list());

  const shared = () => status.latest?.shared_folders ?? [];
  const activePairings = () => (pairings.latest ?? []).filter((p) => p.revoked_at === null).length;

  /** A timestamp as something a person reads, or null when there is none. */
  const lastSync = () => {
    const at = status.latest?.last_push_at ?? null;
    if (!at) return null;
    const when = new Date(at);
    return Number.isNaN(when.getTime()) ? null : when.toLocaleString();
  };

  return (
    <Card elevation="flat" padding="md" class="gap-2" data-testid="relay-home-card">
      <span class="eyebrow-label">always-on relay</span>
      <Switch>
        {/* Loading: say nothing rather than flash "not set up" at someone who
            has in fact set it up. */}
        <Match when={status.loading && status.latest === undefined}>
          <h2 class="font-serif text-h3 text-fg">Always-on relay</h2>
          <p class="font-sans text-body text-fg-tertiary">Checking…</p>
        </Match>

        <Match when={status.latest?.enabled === true}>
          <h2 class="font-serif text-h3 text-fg">Your agents can reach this vault</h2>
          <p class="font-sans text-body text-fg-secondary" data-testid="relay-home-summary">
            <Show
              when={shared().length > 0}
              fallback={<>Nothing is shared yet, so agents can see nothing.</>}
            >
              Sharing {shared().length} folder{shared().length === 1 ? "" : "s"}
              <Show when={activePairings() > 0}>
                {" "}
                with {activePairings()} connected client
                {activePairings() === 1 ? "" : "s"}
              </Show>
              .
            </Show>
          </p>
          <p class="font-sans text-caption text-fg-tertiary" data-testid="relay-home-freshness">
            <Show when={lastSync()} fallback={<>Not pushed yet — the relay holds nothing.</>}>
              {(at) => <>Relay holds your notes as of {at()}.</>}
            </Show>
          </p>
          <A href="/settings" class="font-sans text-caption text-accent hover:underline">
            Manage the relay
          </A>
        </Match>

        <Match when={true}>
          <h2 class="font-serif text-h3 text-fg">Reach your vault when this computer is off</h2>
          <p class="font-sans text-body text-fg-secondary">
            Agents can only reach remstow while this machine is awake. The relay keeps the folders
            you choose available to them the rest of the time — nothing is shared by default, and
            only what you share ever leaves this machine.
          </p>
          <p class="font-sans text-caption text-fg-tertiary">
            Run your own — the server is free software — or subscribe and use the hosted one.
          </p>
          <A href="/settings" class="font-sans text-caption text-accent hover:underline">
            Set up the relay
          </A>
        </Match>
      </Switch>
    </Card>
  );
}
