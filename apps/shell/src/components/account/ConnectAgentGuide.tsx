import { createMemo, createSignal, For, type JSX, Show } from "solid-js";
import { Dynamic } from "solid-js/web";
import { Button } from "@/components/primitives/Button";
import { Disclosure } from "@/components/primitives/Disclosure";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
import { type AgentClient, agentSetup, BRIDGE_PAGE } from "@/lib/bridges/setup";
import { sourceAt } from "@/lib/site/config";
import { createCopy } from "@/lib/ui/copy";

/**
 * "Connect an agent": a prompt that has the agent set itself up, or one thing
 * to paste for the app the person uses. The agent then starts the bridge
 * itself, and the first time it is used the bridge opens this app to be
 * approved. Shown in Settings and on the landing page, filled in with this
 * server's address.
 */
type Props = {
  /**
   * True once it is known that nothing is shared with agents. A connected
   * agent would then see an empty vault, which reads as broken, so the
   * share-first step is raised. Unknown (the public page) leaves it quiet.
   */
  nothingShared?: boolean;
  /**
   * "stacked" (Settings): one column. "split" (the landing page): the steps
   * in one column and the setup across two, on the page's three-column grid,
   * so its edges line up with the sections around it.
   */
  layout?: "stacked" | "split";
};

const STEPS: ReadonlyArray<{ readonly title: string; readonly body: string }> = [
  { title: "Add it", body: "It runs a small bridge on your own computer." },
  {
    title: "Type the five characters",
    body: "The first time your agent uses Superstow, a page opens in your browser. Type the five characters your agent shows you, and approve.",
  },
  {
    title: "Share a folder",
    body: "Agents see only what you share. Right-click a folder or note and choose Agent access.",
  },
];

const NOTE = "font-sans text-caption text-fg-secondary m-0";
const HEADING = "font-sans text-ui font-medium text-fg m-0";

export function ConnectAgentGuide(props: Props) {
  const split = () => props.layout === "split";
  // One level under what holds it: a page section's h2, or a Settings card's h3.
  const Heading = (heading: { readonly children: string }) => (
    <Dynamic component={split() ? "h3" : "h4"} class={HEADING}>
      {heading.children}
    </Dynamic>
  );
  const setup = agentSetup(typeof window === "undefined" ? "" : window.location.origin);
  const [client, setClient] = createSignal<AgentClient>(setup.clients[0].client);
  const current = createMemo(
    () => setup.clients.find((s) => s.client === client()) ?? setup.clients[0],
  );

  return (
    <div
      // Split: the same columns and gap as the site's PointGrid.
      class={split() ? "grid grid-cols-1 md:grid-cols-3 gap-x-10 gap-y-8" : "flex flex-col gap-5"}
      data-testid="connect-agent-guide"
    >
      <div class="flex flex-col gap-5">
        <Show when={props.nothingShared}>
          <p
            class="font-sans text-caption text-fg m-0 px-3 py-2 border border-warning/20 bg-warning-soft"
            role="note"
          >
            <span class="font-medium">Nothing is shared yet.</span> A connected agent sees an empty
            vault until you share something (step 3).
          </p>
        </Show>
        <ol class="list-none p-0 m-0 flex flex-col gap-4">
          <For each={STEPS}>
            {(step, i) => (
              <li class="flex gap-3">
                <span
                  class="font-mono text-caption leading-[1.6] text-accent-ink"
                  aria-hidden="true"
                >
                  {i() + 1}
                </span>
                <div class="flex flex-col gap-1 min-w-0">
                  <p class={HEADING}>{step.title}</p>
                  <p class={NOTE}>{step.body}</p>
                </div>
              </li>
            )}
          </For>
        </ol>
      </div>

      <div class={`flex flex-col gap-6 min-w-0 ${split() ? "md:col-span-2" : ""}`}>
        <div class="flex flex-col gap-2">
          <Heading>Ask your agent to set it up</Heading>
          <CopyBlock
            text={setup.prompt}
            label="Copy prompt"
            testId="connect-agent-prompt"
            note="For any agent that can run commands. Claude Desktop's chat can't: add it yourself."
          />
        </div>

        <div class="flex flex-col gap-2">
          <Heading>Or add it yourself</Heading>
          <SegmentedControl
            ariaLabel="Agent app"
            size="sm"
            class="flex-wrap self-start"
            value={client()}
            onChange={setClient}
            options={setup.clients.map((s) => ({ value: s.client, label: s.label }))}
          />
          <CopyBlock
            text={current().snippet}
            label="Copy"
            testId="connect-agent-snippet"
            note={current().where}
          />
          <p class={NOTE}>
            Using something else? Any agent that can run a local MCP server should work:{" "}
            <a href={BRIDGE_PAGE} rel="noopener noreferrer">
              the package on npm
            </a>
            <Show when={sourceAt("HEAD", "docs/mcp-setup.md")}>
              {(url) => (
                <>
                  {", "}
                  <a href={url()} rel="noopener noreferrer">
                    the setup guide
                  </a>
                </>
              )}
            </Show>
            .
          </p>
        </div>

        <div class="flex flex-col gap-2">
          <p class="font-sans text-caption text-fg-tertiary m-0" data-testid="connect-agent-needs">
            Needs Node.js 18 or later. AI chat in a web browser can't connect yet:{" "}
            <a href="/security#web-browser">why not</a>.
          </p>
          <Disclosure label="Is your agent on another machine?">
            <p class="mt-2 mb-0">
              On a server with no browser, for example, your agent gives you a command to run there.
              It prints a link: open it in the browser on your own computer.
            </p>
          </Disclosure>
        </div>
      </div>
    </div>
  );
}

/** Text to paste somewhere else, wrapped so all of it shows, with its button. */
function CopyBlock(props: {
  readonly text: string;
  readonly label: string;
  readonly testId: string;
  readonly note: JSX.Element;
}) {
  const { copied, copy } = createCopy();
  return (
    <>
      <p class="font-sans text-caption text-fg-tertiary m-0">{props.note}</p>
      <pre
        class="m-0 p-3 font-mono text-[12px] leading-relaxed text-fg-secondary bg-surface-2 border border-hairline-3 whitespace-pre-wrap [overflow-wrap:anywhere]"
        data-testid={props.testId}
      >
        {/* Each word is a box of its own, so a line breaks only at a space: a
            browser would otherwise split `--` in two. */}
        <For each={props.text.split(/(\s+)/)}>
          {(part) => (part.trim() ? <span class="inline-block">{part}</span> : part)}
        </For>
      </pre>
      <div>
        <Button variant="secondary" size="sm" onClick={() => void copy(props.text)}>
          {copied() === props.text ? "Copied" : props.label}
        </Button>
      </div>
    </>
  );
}
