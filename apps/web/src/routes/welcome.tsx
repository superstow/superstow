import { useNavigate } from "@solidjs/router";
import { For } from "solid-js";
import { AppShell } from "@/components/chrome/AppShell";
import { Sidebar } from "@/components/chrome/Sidebar";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Divider } from "@/components/primitives/Divider";
import { PageHeader } from "@/components/primitives/PageHeader";
import { endSession } from "@/lib/session";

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
  const navigate = useNavigate();

  function signOut() {
    endSession();
    navigate("/", { replace: true });
  }

  return (
    <AppShell onSignOut={signOut} sidebar={<Sidebar />}>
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
      </div>
    </AppShell>
  );
}
