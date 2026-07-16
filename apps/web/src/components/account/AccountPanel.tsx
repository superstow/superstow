import { createResource, Show } from "solid-js";
import { transport } from "@/lib/transport";
import { AccountInfoCard } from "./AccountInfoCard";
import { ComposerDefaultsCard } from "./ComposerDefaultsCard";
import { McpClientsList } from "./McpClientsList";
import { SessionsList } from "./SessionsList";

/**
 * The account section — account info, composer defaults, active sessions, and
 * paired MCP clients. Composed into the merged Settings page under its
 * "Account" heading; rendered without its own page header/padding so it slots
 * into a section. Sign out lives on the rail, not here.
 */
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
            <SessionsList />
            <McpClientsList accountId={acc().account_id} />
          </>
        )}
      </Show>
    </div>
  );
}
