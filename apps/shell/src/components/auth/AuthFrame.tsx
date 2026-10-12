import { A } from "@solidjs/router";
import { type JSX, Show } from "solid-js";
import { BrandLockup } from "@/components/primitives/BrandLockup";

/**
 * The shared sign-in / unlock skeleton (redesign spec 06). A monochrome left
 * half holds the credential block (the passed children) centred, with a larger
 * wordmark above it; the right half is a decorative monochrome gradient panel.
 *
 * The gradient is the feature itself, not a photo placeholder; it's purely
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

      {/* Right half: a decorative monochrome gradient panel. Built from ink
          washes rather than literal white, so the lock screen has a gradient
          in light mode too rather than a flat slab of canvas. */}
      <div
        class="hidden lg:block w-1/2 shrink-0"
        style={{
          background:
            "radial-gradient(120% 70% at 52% 4%, var(--ink-06), transparent 52%), linear-gradient(90deg, transparent 30%, var(--ink-04) 50%, transparent 70%), var(--base)",
        }}
        aria-hidden="true"
      />
    </main>
  );
}
