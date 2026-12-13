import { A } from "@solidjs/router";
import { For, Show } from "solid-js";
import { ConnectAgentGuide } from "@/components/account/ConnectAgentGuide";
import { LinkButton } from "@/components/primitives/Button";
import { cheapestDuration, PAYMENTS_OPEN, PLANS, perMonth, SELF_HOSTED } from "@/lib/billing/plans";
import { BRIDGE_PUBLISHED } from "@/lib/bridges/setup";
import { SITE } from "@/lib/site/config";
import { SOURCE_PUBLIC } from "@/lib/site/source";
import { LandingStory } from "./landing/LandingStory";
import { PointGrid, Section } from "./Section";
import { SignUpFree } from "./SignUp";
import { WorksWith } from "./WorksWith";

/** The plans beside each other; self-hosting only once the source is out. */
const PLAN_CARDS = SOURCE_PUBLIC ? [PLANS.free, PLANS.paid, SELF_HOSTED] : [PLANS.free, PLANS.paid];

const STEPS = [
  {
    title: "1. Add Superstow to your app",
    // How it works, not a step to take now: until the bridge is on npm the
    // setup goes to invited users, and the landing shows none.
    body: BRIDGE_PUBLISHED
      ? "In Claude Desktop, paste a short setup into its settings. In a coding agent, paste one line. Either way, it starts a small bridge on your computer."
      : "Claude Desktop takes a short setup in its settings, a coding agent one line. Either way, the app starts a small bridge on your computer. Invited users get setup details with their invite.",
  },
  {
    title: "2. Approve the code",
    body: "The bridge opens Superstow and prints the characters to type there. Then approve. Nothing is shared until you do.",
  },
  {
    title: "3. It reads what you shared",
    body: "The bridge decrypts only your shared notes, on your machine. Revoke it whenever you like, and the key it held stops working.",
  },
] as const;

const SIMPLE = [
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
    body: "Import a folder of markdown notes as it is, YAML frontmatter and links included. Frontmatter the app can't store as fields is kept aside and comes back when you export. Export everything as markdown whenever you like.",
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
      <LandingStory />

      <Section
        id="agents"
        eyebrow="Connecting an agent"
        title="Connect the app you already use."
        lead="Agents reach your notes through a small bridge that runs on your own computer, started by the agent app itself. The server never decrypts your notes for anyone, agents included."
      >
        <PointGrid items={STEPS} />
        <WorksWith />
        <Show when={BRIDGE_PUBLISHED}>
          <div class="mt-12">
            <ConnectAgentGuide layout="split" />
          </div>
        </Show>
      </Section>

      <Section
        eyebrow="Simple by design"
        title="Memory you can read and correct."
        lead="The notes and the editor are how you see what your agents know, and fix it when it's wrong. Few features, each one earning its place."
      >
        <PointGrid items={SIMPLE} columns={2} />
      </Section>

      <Section
        eyebrow="Honest about the limits"
        title="What the server can and cannot see."
        lead="Your notes are encrypted in your browser before they reach the server, so it cannot read what is in them: not the text, the titles or the folder names. It can see that you have an account, how much you store, when things change, and which notes you share with agents. The security page lists it all."
      >
        <LinkButton href="/security" variant="secondary">
          Read the security page
        </LinkButton>
      </Section>

      <Section
        eyebrow="Pricing"
        title="Free to use. Pay for room and for trusted agents, never for privacy."
      >
        <div
          class={`grid grid-cols-1 gap-6 ${PLAN_CARDS.length === 3 ? "md:grid-cols-3" : "md:grid-cols-2"}`}
        >
          <For each={PLAN_CARDS}>
            {(plan) => (
              <div class="border border-hairline-2 rounded-lg p-6 flex flex-col gap-3">
                <span class="font-sans text-h3 text-fg">{plan.name}</span>
                <span class="font-sans text-ui text-fg-secondary">{plan.blurb}</span>
              </div>
            )}
          </For>
        </div>
        <p class="font-sans text-ui text-fg-secondary mt-6 mb-0">
          Paid time from {perMonth(cheapest)}, prepaid, no subscription.{" "}
          {PAYMENTS_OPEN ? "" : "Paid plans open soon. "}
          <A href="/pricing" class="text-fg">
            See pricing
          </A>
        </p>
      </Section>

      <Section title="Start with one folder.">
        <div class="flex flex-wrap items-center gap-3">
          <SignUpFree />
          {/* Null until the source is public (see `SOURCE_PUBLIC`). */}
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
