import { For } from "solid-js";
import { RelayHomeCard } from "@/components/chrome/RelayHomeCard";
import { Card } from "@/components/primitives/Card";
import { PageHeader } from "@/components/primitives/PageHeader";
import { IS_DESKTOP } from "@/lib/platform";

type SurfaceCard = {
  eyebrow: string;
  title: string;
  desc: string;
};

const SURFACES: ReadonlyArray<SurfaceCard> = [
  {
    eyebrow: "drafting",
    title: "Write notes with structure",
    desc: "Markdown body, typed frontmatter, stable section anchors.",
  },
  {
    eyebrow: "composing",
    title: "Craft prompts to send to AI",
    desc: "@-reference your vault, copy out wrapped for your model of choice.",
  },
  {
    eyebrow: "reviewing",
    title: "Triage what agents propose",
    desc: "Accept, edit, or discard with a clear audit of who proposed what.",
  },
];

export default function WelcomeRoute() {
  return (
    <div class="mx-auto w-full max-w-3xl flex flex-col gap-12 px-8 py-16">
      <PageHeader
        eyebrow="Welcome"
        title="A thoughtful place for your notes."
        description="Open a note from the sidebar to get started. Here's what you'll find in each part of the app."
      />

      <div class="grid gap-4">
        <For each={SURFACES}>
          {(surface) => (
            <Card elevation="flat" padding="md" class="gap-2">
              <span class="eyebrow-label">{surface.eyebrow}</span>
              <h2 class="font-serif text-h3 text-fg">{surface.title}</h2>
              <p class="font-sans text-body text-fg-secondary">{surface.desc}</p>
            </Card>
          )}
        </For>
        {/* The relay is a desktop connection; the web app has none to show.
            Folded at build time, because the card reads relay status on mount
            and the web transport refuses it. */}
        {IS_DESKTOP ? <RelayHomeCard /> : null}
      </div>
    </div>
  );
}
