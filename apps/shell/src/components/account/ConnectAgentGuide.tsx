import { createMemo, createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
import { type AgentClient, clientSetups } from "@/lib/bridges/setup";
import { createCopy } from "@/lib/ui/copy";

/**
 * "Connect an agent": one thing to paste for the client the person uses. The
 * agent then starts the bridge itself, and the first time it is used the
 * bridge opens this app to be approved. Shown in Settings and on the landing
 * page, filled in with this server's address.
 */
export function ConnectAgentGuide() {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const setups = createMemo(() => clientSetups(origin));
  const [client, setClient] = createSignal<AgentClient>("claude-code");
  const current = createMemo(() => setups().find((s) => s.client === client()) ?? setups()[0]);
  const { copied, copy } = createCopy();

  return (
    <div class="flex flex-col gap-3" data-testid="connect-agent-guide">
      <SegmentedControl
        ariaLabel="Agent client"
        size="sm"
        class="flex-wrap"
        value={client()}
        onChange={setClient}
        options={setups().map((s) => ({ value: s.client, label: s.label }))}
      />
      <Show when={current()}>
        {(setup) => (
          <div class="flex flex-col gap-2">
            <span class="font-sans text-caption text-fg-tertiary">{setup().where}</span>
            <pre
              class="m-0 p-3 overflow-x-auto font-mono text-[12px] leading-relaxed text-fg-secondary bg-surface-2 border border-hairline-3 whitespace-pre"
              data-testid="connect-agent-snippet"
            >
              {setup().snippet}
            </pre>
            <div>
              <Button variant="secondary" size="sm" onClick={() => void copy(setup().snippet)}>
                {copied() === setup().snippet ? "Copied" : "Copy"}
              </Button>
            </div>
          </div>
        )}
      </Show>
      <p class="font-sans text-caption text-fg-tertiary max-w-prose m-0">
        The first time the agent uses Remstow, the bridge opens Remstow in your browser and asks you
        to approve it. Check the code matches the one the bridge shows. It can then read only what
        you share, and what it writes waits for your review unless you trusted that place.
      </p>
    </div>
  );
}
