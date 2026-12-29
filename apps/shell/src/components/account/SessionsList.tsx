import { createResource, For, Show } from "solid-js";
import { ArmedButton } from "@/components/primitives/ArmedButton";
import { Badge } from "@/components/primitives/Badge";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import { describeUserAgent } from "@/lib/format/user-agent";
import { transport } from "@/lib/transport";
import { createArmedAction } from "@/lib/ui/armed-action";
import { SettingMessage, SettingsCard } from "./SettingsCard";

type Props = {
  /** Bumped by a sibling that changed the session set (a passphrase change
   *  signs other devices out), so the list re-reads rather than going stale. */
  readonly version?: number;
};

export function SessionsList(props: Props) {
  const [sessions, { refetch }] = createResource(
    () => props.version ?? 0,
    () => transport.sessions.list(),
  );
  const revoke = createArmedAction(async (sessionId) => {
    await transport.sessions.revoke(sessionId);
    await refetch();
  }, "Couldn't revoke session.");
  const { error } = revoke;

  return (
    <SettingsCard title="Sessions">
      <Show
        when={!sessions.loading}
        fallback={<p class="m-0 font-sans text-caption text-fg-tertiary">Loading…</p>}
      >
        <Show
          when={!sessions.error && sessions()}
          fallback={<SettingMessage tone="error">Couldn't load sessions.</SettingMessage>}
        >
          <ul class="flex flex-col list-none pl-0 m-0">
            <For each={sessions()}>
              {(session) => (
                <li class="flex items-center justify-between gap-4 py-3 first:pt-0 last:pb-0 border-b border-hairline-3 last:border-b-0">
                  <div class="flex flex-col gap-1 min-w-0">
                    <span class="flex items-center gap-2 min-w-0">
                      <span
                        class="font-sans text-ui text-fg truncate"
                        title={session.user_agent ?? undefined}
                      >
                        {describeUserAgent(session.user_agent)}
                      </span>
                      <Show when={session.is_current}>
                        <Badge tone="accent">This device</Badge>
                      </Show>
                    </span>
                    <span class="font-sans text-caption text-fg-tertiary">
                      Signed in {shortDate(session.created_at)}
                      {" · "}Active {relativeTime(session.last_seen_at)}
                      <Show when={!session.is_current && session.expires_at}>
                        {(expiresAt) => (
                          <>
                            {" · "}Expires {shortDate(expiresAt())}
                          </>
                        )}
                      </Show>
                    </span>
                  </div>
                  <Show when={!session.is_current}>
                    <ArmedButton
                      action={revoke}
                      id={session.session_id}
                      label="Revoke"
                      armedLabel="Click again to revoke"
                      pendingLabel="Revoking…"
                    />
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>

      <Show when={error()}>{(msg) => <SettingMessage tone="error">{msg()}</SettingMessage>}</Show>
    </SettingsCard>
  );
}
