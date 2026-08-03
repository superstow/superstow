import { For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Divider } from "@/components/primitives/Divider";
import { PageHeader } from "@/components/primitives/PageHeader";

type SurfaceCard = {
  eyebrow: string;
  title: string;
  desc: string;
};

/**
 * The billing block is hosted-only, and folded out of the desktop build.
 *
 * A local vault is the free default: there is no account, no server and nothing
 * to top up, so telling a desktop user that "writing is paused until you top up"
 * is both false and the worst possible first impression for the audience this
 * app is for. A build-time constant, so the branch is eliminated rather than
 * merely skipped.
 */
const SHOW_BILLING = import.meta.env.VITE_DESKTOP !== "true";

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
        title="A calm place for your notes."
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
      </div>

      <Show when={SHOW_BILLING}>
        <Divider weight="default" />

        <section class="flex flex-col items-center gap-4 text-center">
          <p class="font-sans text-body text-fg-secondary max-w-md">
            mondview is in preview mode. Writing is paused until you top up.
          </p>
          <Button
            variant="primary"
            size="lg"
            onClick={() => console.info("[top-up] stub — checkout wiring is deferred")}
          >
            Top up to start writing
          </Button>
          <Button variant="link" onClick={() => console.info("[welcome] dismissed")}>
            I'll explore first — dismiss this screen
          </Button>
        </section>
      </Show>
    </div>
  );
}
