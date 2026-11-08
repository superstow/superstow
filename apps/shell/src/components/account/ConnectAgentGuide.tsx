import { createMemo, createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
import {
  type AgentClient,
  BRIDGE_PACKAGE,
  BRIDGE_PUBLISHED,
  BRIDGE_SOURCE_BINARY,
  BRIDGE_VERSION,
  clientSetups,
} from "@/lib/bridges/setup";
import { SITE } from "@/lib/site/config";
import { createCopy } from "@/lib/ui/copy";

/**
 * "Connect an agent": one thing to paste for the client the person uses. The
 * agent then starts the bridge itself, and the first time it is used the
 * bridge opens this app to be approved. Shown in Settings and on the landing
 * page, filled in with this server's address.
 */
type Props = {
  /**
   * True once it is known that nothing is shared with agents. A connected
   * agent would then see an empty vault, which reads as broken, so the
   * share-first step is raised. Unknown (the public page) leaves it quiet.
   */
  nothingShared?: boolean;
  /**
   * "stacked" (Settings): one column. "split" (the landing page): the notes
   * in one column and the setup across two, on the page's three-column grid,
   * so its edges line up with the sections around it.
   */
  layout?: "stacked" | "split";
};

const NOTE = "font-sans text-caption text-fg-secondary max-w-prose m-0";

export function ConnectAgentGuide(props: Props) {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const setups = createMemo(() => clientSetups(origin));
  const [client, setClient] = createSignal<AgentClient>("claude-desktop");
  const current = createMemo(() => setups().find((s) => s.client === client()) ?? setups()[0]);
  const { copied, copy } = createCopy();

  const Needs = () => (
    <p class={NOTE} data-testid="connect-agent-needs">
      You need Node.js 18 or later (for <code class="font-mono">npx</code>) and an agent app that
      runs on your computer, such as Claude Desktop, Claude Code, Codex or Cursor. AI chat in a web
      browser, such as Claude or ChatGPT on the web, can't connect yet:{" "}
      <a href="/security#web-browser">why not</a>.
    </p>
  );

  const ShareFirst = () => (
    <Show
      when={props.nothingShared}
      fallback={
        <p class={NOTE} data-testid="connect-agent-share-first">
          Agents see only what you share. Right-click a folder or note in the sidebar and choose
          Agent access to share it.
        </p>
      }
    >
      <p
        class="font-sans text-caption text-fg max-w-prose m-0 px-3 py-2 border border-warning/20 bg-warning-soft"
        role="note"
        data-testid="connect-agent-share-first"
      >
        <span class="font-medium">Share something first.</span> Nothing is shared yet, so a
        connected agent would see an empty vault. Right-click a folder or note in the sidebar and
        choose Agent access.
      </p>
    </Show>
  );

  const Setup = () => (
    <>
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
      <Show when={!BRIDGE_PUBLISHED}>
        {/* As wide as the snippet it explains. */}
        <p
          class="font-sans text-caption text-fg-secondary m-0"
          data-testid="connect-agent-from-source"
        >
          The bridge package isn't published yet, so the line above won't run. Until it is, build
          the bridge from {SITE.sourceUrl ? <a href={SITE.sourceUrl}>the source</a> : "the source"}{" "}
          with <code class="font-mono">cargo build --release -p superstow-bridge</code>, and use the
          path to <code class="font-mono">{BRIDGE_SOURCE_BINARY}</code> in place of{" "}
          <code class="font-mono">
            npx -y {BRIDGE_PACKAGE}@{BRIDGE_VERSION}
          </code>
          .
        </p>
      </Show>
    </>
  );

  const FirstUse = () => (
    <p class="font-sans text-caption text-fg-tertiary max-w-prose m-0">
      The first time the agent uses Superstow, the bridge opens Superstow in your browser and asks
      you to approve it. On a machine with no browser (over SSH, say), open the link it prints
      instead. Check the code matches the one the bridge shows. It can then read only what you
      share, and what it writes waits for your review unless you trusted that place.
    </p>
  );

  return (
    <Show
      when={props.layout === "split"}
      fallback={
        <div class="flex flex-col gap-3" data-testid="connect-agent-guide">
          <Needs />
          <ShareFirst />
          <Setup />
          <FirstUse />
        </div>
      }
    >
      {/* Same columns and gap as the site's PointGrid. */}
      <div
        class="grid grid-cols-1 md:grid-cols-3 gap-x-10 gap-y-6"
        data-testid="connect-agent-guide"
      >
        <div class="flex flex-col gap-3">
          <Needs />
          <ShareFirst />
          <FirstUse />
        </div>
        <div class="md:col-span-2 flex flex-col gap-3 min-w-0">
          <Setup />
        </div>
      </div>
    </Show>
  );
}
