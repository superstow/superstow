import { For, Show } from "solid-js";
import { LinkButton } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { PageHeader } from "@/components/primitives/PageHeader";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { useBillingSummary } from "@/lib/billing/use-billing-summary";

type Step = {
  readonly title: string;
  readonly desc: string;
  readonly action?: { readonly label: string; readonly href: string };
  /** It offers Trusted: say when that needs paid time. */
  readonly offersTrusted?: true;
};

/** What a new vault is for, in the order most people do it. */
const STEPS: ReadonlyArray<Step> = [
  {
    title: "Write, or bring your notes",
    desc: "Start a note with + in the sidebar, or import a folder of markdown, frontmatter and links included.",
    action: { label: "Import notes", href: "/settings#notes" },
  },
  {
    title: "Choose what agents may read",
    offersTrusted: true,
    desc: "Everything starts private. Mark a folder or note Shared to let agents read it, or Trusted to let their edits land without review. Right-click it in the sidebar, or press and hold on a touch screen.",
  },
  {
    title: "Connect an agent",
    desc: "Add Superstow to Claude Code, Cursor or any MCP client. It runs a small bridge on your computer that holds only the key to what you shared.",
    action: { label: "Set up an agent", href: "/settings#agents" },
  },
  {
    title: "Review what agents propose",
    desc: "Proposals wait in To review. Accept, edit or discard each one; nothing outside a trusted note changes without you.",
  },
];

export default function WelcomeRoute() {
  const billing = useBillingSummary();
  return (
    <div class="mx-auto w-full max-w-3xl flex flex-col gap-10 px-6 sm:px-8 py-12 sm:py-16">
      <PageHeader
        eyebrow="Welcome"
        title="Your vault is ready."
        description="Encrypted in this browser before anything is saved. Here is how most people start."
      />
      <ol class="list-none p-0 m-0 grid gap-4">
        <For each={STEPS}>
          {(step, i) => (
            <li>
              <Card elevation="flat" padding="md" class="gap-2">
                <span class="eyebrow-label">Step {i() + 1}</span>
                <h2 class="font-serif text-h3 text-fg m-0">{step.title}</h2>
                <p class="font-sans text-body text-fg-secondary m-0">
                  {step.desc}
                  <Show when={step.offersTrusted && !mayMarkTrusted(billing())}>
                    {" "}
                    Trusted needs paid time.
                  </Show>
                </p>
                {step.action && (
                  <div class="pt-2">
                    <LinkButton href={step.action.href} variant="secondary" size="sm">
                      {step.action.label}
                    </LinkButton>
                  </div>
                )}
              </Card>
            </li>
          )}
        </For>
      </ol>
    </div>
  );
}
