import { createResource, Show } from "solid-js";
import { transport } from "@/lib/transport";
import { AccountInfoCard } from "./AccountInfoCard";
import { ComposerDefaultsCard } from "./ComposerDefaultsCard";
import { SessionsList } from "./SessionsList";

/**
 * The account section — account info, composer defaults, and active sessions.
 * Composed into the merged Settings page under its "Account" heading; rendered
 * without its own page header/padding so it slots into a section. Paired MCP
 * clients and the relay live in the "MCP" section, not here — they answer "who
 * can reach the machine", not "whose account is this". Locking the vault lives
 * on the rail, not here.
 *
 * Server sessions do not exist on a local vault — there is one process holding
 * one key — so the sessions card is folded out of the desktop build rather than
 * shown empty. A build-time constant, so the branch is eliminated entirely
 * rather than merely skipped.
 */
const SHOW_SERVER_SESSIONS = import.meta.env.VITE_DESKTOP !== "true";
export function AccountPanel() {
  const [account] = createResource(() => transport.account.get());

  return (
    <div class="flex flex-col gap-6">
      <Show
        when={account()}
        fallback={<p class="font-sans text-caption text-fg-tertiary">Loading account…</p>}
      >
        {(acc) => (
          <>
            <AccountInfoCard account={acc()} />
            <ComposerDefaultsCard />
            <Show when={SHOW_SERVER_SESSIONS}>
              <SessionsList />
            </Show>
          </>
        )}
      </Show>
    </div>
  );
}
