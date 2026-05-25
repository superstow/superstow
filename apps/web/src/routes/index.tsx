import { A } from "@solidjs/router";
import { Button } from "@/components/primitives/Button";
import { Wordmark } from "@/components/primitives/Wordmark";

export default function Home() {
  return (
    <main class="min-h-screen flex flex-col items-center justify-center gap-8 p-8 bg-page">
      <div class="flex flex-col items-center gap-4 text-center max-w-xl">
        <Wordmark size="hero" />
        <p class="font-serif text-body text-fg-secondary leading-relaxed">
          An encrypted memory layer for the notes you keep — and the agents you trust to read from
          them.
        </p>
      </div>
      <div class="flex items-center gap-3">
        <A href="/signin" class="no-underline">
          <Button variant="primary" size="md">
            Sign in
          </Button>
        </A>
        <A href="/signup" class="no-underline">
          <Button variant="secondary" size="md">
            Create account
          </Button>
        </A>
      </div>
      <p class="font-sans text-caption text-fg-tertiary">
        Design reference at <a href="/_design">/_design</a>.
      </p>
    </main>
  );
}
