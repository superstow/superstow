import { A } from "@solidjs/router";
import { type JSX, Show } from "solid-js";
import { BrandLockup } from "@/components/primitives/BrandLockup";

/**
 * The shared sign-in / unlock skeleton. The left half holds the credential
 * block (the passed children) centred, with a larger wordmark above it; the
 * right half is a decorative panel: a dot matrix over a slow accent glow.
 *
 * The panel is the feature itself, not a photo placeholder; it's purely
 * decorative (aria-hidden) and drops on narrow viewports so the credentials
 * always have room.
 */
export function AuthFrame(props: {
  children: JSX.Element;
  /**
   * Where the wordmark links. `null` renders it as plain text — the desktop
   * build has no landing page, so a link home would loop back through the
   * router to this same screen.
   */
  homeHref?: string | null;
}) {
  const homeHref = () => (props.homeHref === undefined ? "/" : props.homeHref);
  return (
    <main class="min-h-screen bg-page text-fg flex">
      {/* Left half: a larger wordmark above the centred credential block. */}
      <div class="flex-1 flex flex-col items-center justify-center min-h-screen px-8 py-12">
        <div class="w-full max-w-[380px]">
          <Show
            when={homeHref()}
            fallback={
              <div class="mb-9">
                <BrandLockup size="lg" />
              </div>
            }
          >
            {(href) => (
              <A
                href={href()}
                class="inline-block no-underline focus-ring rounded-sm mb-9"
                aria-label="Remstow home"
              >
                <BrandLockup size="lg" />
              </A>
            )}
          </Show>
          {props.children}
        </div>
      </div>

      {/* Right half: a decorative dot matrix over a slow accent glow
          (styles in global.css). Hidden on narrow viewports. */}
      <div class="hidden lg:block w-1/2 shrink-0 p-5" aria-hidden="true">
        <div class="auth-panel h-full" />
      </div>
    </main>
  );
}
