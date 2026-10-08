import { A, Navigate } from "@solidjs/router";
import { Button } from "@/components/primitives/Button";
import { Wordmark } from "@/components/primitives/Wordmark";
import { transport } from "@/lib/transport";

/**
 * "/" on the web is the front door: sign in or create an account. The desktop
 * app opens at "/" too, but its user wants their vault, not a pitch, so it goes
 * straight through. Folded at build time so each bundle carries only its own.
 */
const USE_DESKTOP = import.meta.env.VITE_DESKTOP === "true";

export default function Home() {
  // An open vault has nothing to do at the front door.
  if (USE_DESKTOP || transport.isUnlocked()) return <Navigate href="/welcome" />;

  return (
    <main class="min-h-screen flex flex-col items-center justify-center gap-8 p-8 bg-page">
      <div class="flex flex-col items-center gap-4 text-center max-w-xl">
        <Wordmark size="hero" />
        <p class="font-serif text-body text-fg-secondary leading-relaxed">
          A calm place to think, and a reviewed memory for the agents you choose to share it with.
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
    </main>
  );
}
