import { A } from "@solidjs/router";
import type { JSX } from "solid-js";
import { Wordmark } from "@/components/primitives/Wordmark";

/**
 * The shared sign-in / unlock skeleton (redesign spec 06, mock v17). A sparse
 * monochrome left column — wordmark pinned top-left, the credential block (the
 * passed children) centred — flanked by a decorative monochrome gradient panel
 * in the right third behind a hairline frame.
 *
 * The gradient is the feature itself, not a photo placeholder; it's purely
 * decorative (aria-hidden) and drops on narrow viewports so the credentials
 * always have room.
 */
export function AuthFrame(props: { children: JSX.Element }) {
  return (
    <main class="min-h-screen bg-page text-fg flex">
      {/* Left credential column: wordmark pinned top-left, credentials centred. */}
      <div class="relative flex-1 flex flex-col items-center justify-center min-h-screen px-8 py-12">
        <A
          href="/"
          class="absolute top-10 left-8 sm:left-12 no-underline focus-ring rounded-sm"
          aria-label="mondview home"
        >
          <Wordmark size="sm" />
        </A>
        <div class="w-full max-w-[380px]">{props.children}</div>
      </div>

      {/* Right third: a decorative monochrome gradient panel behind a hairline. */}
      <div class="hidden lg:block w-[34%] max-w-[460px] shrink-0 p-6">
        <div
          class="h-full border border-hairline-3 overflow-hidden"
          style={{
            background:
              "radial-gradient(120% 70% at 52% 4%, rgba(255,255,255,0.07), transparent 52%), linear-gradient(90deg, transparent 38%, rgba(255,255,255,0.035) 50%, transparent 62%), #0b0b0c",
          }}
          aria-hidden="true"
        />
      </div>
    </main>
  );
}
