import { createResource, createSignal, For, Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { Session } from "@/lib/api/types";
import { relativeTime, shortDate } from "@/lib/format/datetime";
import { ApiErrorResponse, transport } from "@/lib/transport";

const CONFIRM_TIMEOUT_MS = 5000;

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
  const [armedId, setArmedId] = createSignal<string | null>(null);
  const [pendingId, setPendingId] = createSignal<string | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let disarmTimer: ReturnType<typeof setTimeout> | null = null;

  function arm(sessionId: string) {
    if (disarmTimer) clearTimeout(disarmTimer);
    setArmedId(sessionId);
    disarmTimer = setTimeout(() => setArmedId(null), CONFIRM_TIMEOUT_MS);
  }

  async function commit(sessionId: string) {
    if (disarmTimer) clearTimeout(disarmTimer);
    setArmedId(null);
    setPendingId(sessionId);
    setError(null);
    try {
      await transport.sessions.revoke(sessionId);
      await refetch();
    } catch (err) {
      setError(err instanceof ApiErrorResponse ? err.message : "Couldn't revoke session.");
    } finally {
      setPendingId(null);
    }
  }

  function onRevokeClick(session: Session) {
    if (armedId() === session.session_id) {
      void commit(session.session_id);
    } else {
      arm(session.session_id);
    }
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Sessions</span>}>
      <Show
        when={!sessions.loading}
        fallback={<p class="font-sans text-caption text-fg-tertiary">Loading…</p>}
      >
        <Show
          when={sessions()}
          fallback={<p class="font-sans text-caption text-danger">Couldn't load sessions.</p>}
        >
          <ul class="flex flex-col list-none pl-0">
            <For each={sessions()}>
              {(session) => (
                <li class="flex items-center justify-between gap-4 py-3 border-b border-hairline-3 last:border-b-0">
                  <div class="flex flex-col gap-1 min-w-0">
                    <span class="flex items-center gap-2 min-w-0">
                      <span class="font-sans text-ui text-fg truncate">
                        {session.user_agent ?? "Unknown device"}
                      </span>
                      <Show when={session.is_current}>
                        <Badge tone="accent">This device</Badge>
                      </Show>
                    </span>
                    <span class="font-sans text-caption text-fg-tertiary">
                      Active {relativeTime(session.last_seen_at)}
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
                    <Button
                      variant={armedId() === session.session_id ? "danger" : "secondary"}
                      size="sm"
                      disabled={pendingId() === session.session_id}
                      onClick={() => onRevokeClick(session)}
                    >
                      {pendingId() === session.session_id
                        ? "Revoking…"
                        : armedId() === session.session_id
                          ? "Click again to revoke"
                          : "Revoke"}
                    </Button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>

      <Show when={error()}>
        <p class="font-sans text-caption text-danger pt-3" role="alert">
          {error()}
        </p>
      </Show>
    </Card>
  );
}
