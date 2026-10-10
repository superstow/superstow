import { A } from "@solidjs/router";
import { For, Show } from "solid-js";
import { LinkButton } from "@/components/primitives/Button";
import { cheapestDuration, PLANS, perMonth } from "@/lib/billing/plans";
import { BRIDGE_PACKAGE, BRIDGE_VERSION } from "@/lib/bridges/setup";
import { SITE } from "@/lib/site/config";
import { PointGrid, Section } from "./Section";

const PILLARS = [
  {
    icon: "i-iconoir-lock",
    title: "Private by default",
    body: "A new note is yours alone. Notes, titles and folder names are encrypted in your browser before they are stored. The server keeps sealed bytes it cannot read.",
  },
  {
    icon: "i-iconoir-eye",
    title: "Shared on purpose",
    body: "Choose a folder or a single note and share it with your agents. Everything else stays private, and an agent cannot even tell it exists.",
  },
  {
    icon: "i-iconoir-git-pull-request",
    title: "Agents propose, you decide",
    body: "What an agent writes arrives as a change you can read, edit and accept, with which agent wrote it. Somewhere you trust, it lands straight away and stays undoable.",
  },
] as const;

const STEPS = [
  {
    title: "1. Paste one line",
    body: "Add remstow to Claude Code, Cursor, Claude Desktop or any MCP client. It starts a small bridge on your computer.",
  },
  {
    title: "2. Approve the code",
    body: "The bridge opens remstow and shows a short code. Check it matches and approve. Nothing is shared until you do.",
  },
  {
    title: "3. It reads what you shared",
    body: "The bridge decrypts only your shared notes, on your machine. Revoke it whenever you like, and the key it held stops working.",
  },
] as const;

const CALM = [
  {
    title: "Folders and notes",
    body: "Plain markdown with frontmatter, in folders. No databases to design, no blocks to learn.",
  },
  {
    title: "Search on your device",
    body: "Search runs in your browser over your decrypted notes. Your queries never reach a server.",
  },
  {
    title: "Bring your vault",
    body: "Import a folder of markdown notes as it is: YAML frontmatter and all, kept exactly. Export everything as markdown whenever you like.",
  },
  {
    title: "Three levels, one control",
    body: "Private, shared or trusted, per folder or per note. You can always see which is which.",
  },
] as const;

export function Landing() {
  const cheapest = cheapestDuration();
  return (
    <>
      <section class="mx-auto w-full max-w-6xl px-5 md:px-8 pt-20 md:pt-32">
        <p class="eyebrow-label m-0 mb-6">Notes for people who work with AI</p>
        <h1 class="font-serif text-hero text-fg m-0 max-w-4xl">
          A vault your agents read from, and ask before they write to.
        </h1>
        <p class="font-sans text-body md:text-h3 text-fg-secondary leading-relaxed mt-8 mb-0 max-w-2xl">
          remstow is a calm, end-to-end encrypted place for your notes. Share the folders you choose
          with Claude, Cursor or any agent that speaks MCP. What they write comes to you as a
          proposal, except where you trust them to just write.
        </p>
        <div class="flex flex-wrap gap-3 mt-10">
          <LinkButton href="/signup" size="lg">
            Start free
          </LinkButton>
          <LinkButton href="#how" size="lg" variant="secondary">
            See how it works
          </LinkButton>
        </div>
        <p class="font-sans text-caption text-fg-tertiary mt-5 mb-0">
          No email needed: an account number and a passphrase. Open source.
        </p>
      </section>

      <Section
        id="how"
        eyebrow="How it works"
        title="Your knowledge stays yours. Your agents get what you hand them."
      >
        <PointGrid items={PILLARS} />
      </Section>

      <Section
        id="agents"
        eyebrow="Connecting an agent"
        title="One line, one approval."
        lead="Agents reach your notes through a bridge that runs on your own computer, started by the agent itself. We never decrypt your notes for anyone, agents included."
      >
        <PointGrid items={STEPS} />
        <pre class="mt-10 mb-0 p-4 overflow-x-auto font-mono text-code text-fg-secondary bg-surface border border-hairline-2 whitespace-pre">
          {`claude mcp add remstow -- npx -y ${BRIDGE_PACKAGE}@${BRIDGE_VERSION}`}
        </pre>
      </Section>

      <Section
        eyebrow="Calm by design"
        title="A writing app first."
        lead="It works as a quiet place to think even if you never connect an agent. Fewer features, chosen carefully."
      >
        <PointGrid items={CALM} columns={2} />
      </Section>

      <Section
        eyebrow="Honest about the limits"
        title="What we can and cannot see."
        lead="We store your notes sealed. We can see that you have an account, how much you store, when things change, and which notes you share with agents, but not what any of them say. The security page lists it all."
      >
        <LinkButton href="/security" variant="secondary">
          Read the security page
        </LinkButton>
      </Section>

      <Section eyebrow="Pricing" title="Free to use. Pay for room, never for privacy.">
        <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
          <For each={[PLANS.free, PLANS.paid]}>
            {(plan) => (
              <div class="border border-hairline-2 p-6 flex flex-col gap-3">
                <span class="font-sans text-h3 text-fg">{plan.name}</span>
                <span class="font-sans text-ui text-fg-secondary">{plan.blurb}</span>
              </div>
            )}
          </For>
        </div>
        <p class="font-sans text-ui text-fg-secondary mt-6 mb-0">
          Paid time from {perMonth(cheapest)}, prepaid, no subscription.{" "}
          <A href="/pricing" class="text-fg">
            See pricing
          </A>
        </p>
      </Section>

      <Section title="Start with one folder.">
        <div class="flex flex-wrap gap-3">
          <LinkButton href="/signup" size="lg">
            Start free
          </LinkButton>
          <Show when={SITE.sourceUrl}>
            {(url) => (
              <LinkButton href={url()} external size="lg" variant="ghost">
                Read the source
              </LinkButton>
            )}
          </Show>
        </div>
      </Section>
    </>
  );
}
