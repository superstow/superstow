import { A, useNavigate } from "@solidjs/router";
import { AppShell } from "@/components/chrome/AppShell";
import { Sidebar } from "@/components/chrome/Sidebar";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Divider } from "@/components/primitives/Divider";
import { endSession } from "@/lib/session";

type SurfaceCard = {
  eyebrow: string;
  title: string;
  desc: string;
  /** Temporary breadcrumb to a seeded note. Superseded by the sidebar once it lands. */
  seedNoteId: string;
};

const SURFACES: ReadonlyArray<SurfaceCard> = [
  {
    eyebrow: "drafting",
    title: "Write notes with structure",
    desc: "Markdown body, typed frontmatter, stable section anchors.",
    seedNoteId: "note-001",
  },
  {
    eyebrow: "composing",
    title: "Craft prompts to send to AI",
    desc: "@-reference your vault, copy out wrapped for your model of choice.",
    seedNoteId: "note-002",
  },
  {
    eyebrow: "reviewing",
    title: "Triage what agents propose",
    desc: "Accept, edit, or discard with a clear audit of who proposed what.",
    seedNoteId: "note-003",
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
      <div class="mx-auto w-full max-w-3xl flex flex-col gap-10 px-6 py-16">
        <header class="flex flex-col gap-3">
          <h1 class="font-serif text-hero text-fg">Welcome to mondview.</h1>
          <p class="font-sans text-body text-fg-secondary">
            Your vault is empty and ready. Here's what you'll find in each part of the app.
          </p>
        </header>

        <div class="grid gap-4">
          {SURFACES.map((surface) => (
            <Card elevation="flat" class="flex items-start justify-between gap-6">
              <div class="flex flex-col gap-2">
                <span class="font-sans text-eyebrow text-fg-tertiary uppercase tracking-wider">
                  {surface.eyebrow}
                </span>
                <h2 class="font-serif text-h3 text-fg">{surface.title}</h2>
                <p class="font-sans text-body text-fg-secondary">{surface.desc}</p>
              </div>
              <A
                href={`/notes/${surface.seedNoteId}`}
                class="inline-flex items-center justify-center h-7 px-3 font-sans text-caption text-fg border border-hairline-1 rounded-md hover:bg-surface focus-ring transition-colors duration-fast ease-mondview no-underline"
              >
                Open seeded note
              </A>
            </Card>
          ))}
        </div>

        <Divider />

        <section class="flex flex-col items-center gap-4 text-center">
          <p class="font-sans text-body text-fg-secondary">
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
