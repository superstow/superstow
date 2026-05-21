import { createResource, Show } from "solid-js";
import { api } from "@/lib/api/client";
import { AccountInfoCard } from "./AccountInfoCard";
import { ComposerDefaultsCard } from "./ComposerDefaultsCard";
import { McpClientsList } from "./McpClientsList";
import { SessionsList } from "./SessionsList";

export function AccountPanel() {
  const [account] = createResource(() => api.account.get());

  return (
    <div class="mx-auto w-full max-w-3xl px-6 py-12 flex flex-col gap-10">
      <header class="flex flex-col gap-2">
        <h1 class="font-serif text-h1 text-fg">Account</h1>
        <p class="font-sans text-body text-fg-secondary">
          Your account number, active sessions, and paired MCP clients.
        </p>
      </header>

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
    </div>
  );
}
