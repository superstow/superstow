import { A } from "@solidjs/router";
import type { JSX } from "solid-js";
import { Wordmark } from "@/components/primitives/Wordmark";

/**
 * The shared sign-in / unlock skeleton (redesign spec 06, mock v17). A sparse
 * monochrome left column — wordmark pinned top-left, the credential block (the
 * passed children) sitting low — flanked by a moody monochrome image slot in
 * the right third behind a hairline frame.
 *
 * The image is a CSS-gradient placeholder; a real owned/licensed asset is a
 * follow-up. It is purely decorative (aria-hidden) and drops on narrow
 * viewports so the credentials always have room.
 */
export function AuthFrame(props: { children: JSX.Element }) {
  return (
    <main class="min-h-screen bg-page text-fg flex">
      {/* Left credential column: wordmark top, the credential block low. */}
      <div class="relative flex-1 flex flex-col min-h-screen px-8 sm:px-16 py-12">
        <A
          href="/"
          class="no-underline focus-ring rounded-sm self-start"
          aria-label="mondview home"
        >
          <Wordmark size="sm" />
        </A>
        <div class="flex-1" />
        <div class="w-full max-w-[380px]">{props.children}</div>
      </div>

      {/* Right third: a monochrome image slot behind a hairline frame. */}
      <div class="hidden lg:block w-[34%] max-w-[460px] shrink-0 p-6">
        <div
          class="relative h-full border border-hairline-3 overflow-hidden"
          style={{
            background:
              "radial-gradient(120% 70% at 52% 4%, rgba(255,255,255,0.07), transparent 52%), linear-gradient(90deg, transparent 38%, rgba(255,255,255,0.035) 50%, transparent 62%), #0b0b0c",
          }}
          aria-hidden="true"
        >
          <span class="absolute bottom-3 right-3 font-mono text-[10px] text-fg-tertiary">
            © monochrome photograph
          </span>
        </div>
      </div>
    </main>
  );
}
