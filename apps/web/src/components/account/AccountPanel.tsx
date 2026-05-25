import { createResource, Show } from "solid-js";
import { PageHeader } from "@/components/primitives/PageHeader";
import { api } from "@/lib/api/client";
import { AccountInfoCard } from "./AccountInfoCard";
import { ComposerDefaultsCard } from "./ComposerDefaultsCard";
import { McpClientsList } from "./McpClientsList";
import { SessionsList } from "./SessionsList";

export function AccountPanel() {
  const [account] = createResource(() => api.account.get());

  return (
    <div class="mx-auto w-full max-w-3xl px-8 py-12 flex flex-col gap-10">
      <PageHeader
        eyebrow="Account"
        title="Your account"
        description="Account number, active sessions, and paired MCP clients."
      />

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
