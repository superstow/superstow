import { A } from "@solidjs/router";
import { createSignal, For, lazy, onCleanup, onMount, Show, Suspense } from "solid-js";
import { createDemoVault, type DemoVault } from "@/components/site/demo/demo-store";
import { BRIDGE_PUBLISHED, clientSetups } from "@/lib/bridges/setup";
import { SOURCE_PUBLIC } from "@/lib/site/source";
import { PrivateBetaLine } from "../PrivateBeta";
import { HeroDrum } from "./HeroDrum";
import { observeNear, observeScrollStep } from "./scroll-step";
import { LANDING_STEPS, type LandingStep, prefersReducedMotion } from "./steps";

// The demo is the heaviest thing on the page: load it on its own, and only
// when its slot is about to be seen.
const AppDemo = lazy(() =>
  import("@/components/site/demo/AppDemo").then((m) => ({ default: m.AppDemo })),
);

/** How long each scene shows while the hero is on screen. */
const AUTOPLAY_MS = 4000;
/** How long a pressed step button holds its scene before autoplay resumes. */
const HOLD_MS = 8000;

/**
 * The top of the landing page: the hero and the four steps, each beside a
 * working copy of the app showing it.
 *
 * One flow serves both layouts. On a wide screen the flow is the left
 * column, and the right column is one stage that stays in view, its demo
 * following whichever step is mid-screen (and cycling through them while
 * the hero is). On a narrower screen the stage is gone and the flow's
 * preview screens appear instead: every block is one screen tall and slides
 * up over the last (styles in site.css).
 */
export function LandingStory() {
  const stageVault = createDemoVault("private");
  const sections: HTMLElement[] = [];
  let linked = false;
  let touched = false;
  let holdUntil = 0;

  let stage: HTMLDivElement | undefined;

  const show = (step: LandingStep) => stageVault.goTo(step.scene);

  observeScrollStep(
    () => sections,
    (step) => {
      linked = step >= 0;
      const s = LANDING_STEPS[step];
      if (s) show(s);
    },
  );

  // A pointer or a key in the stage means someone is using the demo: stop
  // changing it under them.
  onMount(() => {
    const takeOver = () => {
      touched = true;
    };
    stage?.addEventListener("pointerdown", takeOver);
    stage?.addEventListener("keydown", takeOver);
    onCleanup(() => {
      stage?.removeEventListener("pointerdown", takeOver);
      stage?.removeEventListener("keydown", takeOver);
    });
  });

  onMount(() => {
    if (prefersReducedMotion()) return;
    const timer = setInterval(() => {
      // Only while the hero is mid-screen and nobody has taken over.
      if (linked || touched || Date.now() < holdUntil) return;
      const at = LANDING_STEPS.findIndex((s) => s.scene === stageVault.scene());
      show(LANDING_STEPS[(at + 1) % LANDING_STEPS.length] as LandingStep);
    }, AUTOPLAY_MS);
    onCleanup(() => clearInterval(timer));
  });

  return (
    <div class="landing-story">
      <div class="landing-story__flow">
        <section
          ref={(el) => sections.push(el)}
          data-step="-1"
          class="story-screen story-hero"
          aria-labelledby="landing-title"
        >
          <Hero />
        </section>

        <For each={LANDING_STEPS}>
          {(step, i) => (
            <>
              <PhonePreview step={step} />
              <section
                ref={(el) => sections.push(el)}
                data-step={i()}
                class="story-screen story-text"
                aria-label={step.label}
              >
                <StepCopy step={step} last={i() === LANDING_STEPS.length - 1} />
              </section>
            </>
          )}
        </For>
      </div>

      <div class="landing-story__stage">
        <div ref={stage} class="glow-panel h-full flex flex-col gap-3 p-6 xl:p-8">
          <div class="flex-1 min-h-0">
            <DemoSlot vault={stageVault} />
          </div>
          <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <StepButtons
              active={stageVault.scene()}
              onPick={(step) => {
                holdUntil = Date.now() + HOLD_MS;
                show(step);
              }}
            />
            {/* Each step is a different person's vault; say whose. */}
            <p class="eyebrow-label m-0">{stageVault.owner()}</p>
          </div>
        </div>
      </div>
    </div>
  );
}

function Hero() {
  return (
    <div class="flex flex-col justify-center flex-1">
      <h1 id="landing-title" class="font-serif text-hero leading-[1.08] text-fg m-0">
        A vault for you
        <br />
        and <HeroDrum />
      </h1>
      <p class="font-sans text-h3 md:text-[1.3125rem] leading-[1.45] text-fg-secondary mt-6 md:mt-8 mb-0 max-w-[34rem]">
        One memory for all your AI tools. Your agents read only what you share, and ask before they
        write, unless you trust them to.
      </p>
      <p class="font-sans text-ui leading-[1.5] text-fg-tertiary mt-4 mb-0 max-w-[34rem]">
        Built by a developer who wanted one memory for every AI tool, and a say in what each one
        sees.
      </p>
      <div class="flex flex-wrap items-center gap-x-6 gap-y-3 mt-8 md:mt-10">
        <PrivateBetaLine />
        <span class="font-mono text-[11px] text-fg-tertiary">
          {SOURCE_PUBLIC
            ? "Open source. No email needed."
            : "No email needed. The code will be published under the AGPL at public launch."}
        </span>
      </div>
      <p
        class="flex items-center gap-2 mt-auto lg:mt-16 pt-8 mb-0 eyebrow-label"
        aria-hidden="true"
      >
        <span class="i-iconoir-arrow-down icon-xs" />
        See how it works
      </p>
    </div>
  );
}

/** A step's words. The last one carries the way on, to the security page. */
function StepCopy(props: { readonly step: LandingStep; readonly last: boolean }) {
  return (
    <div class="flex flex-col justify-center flex-1">
      <p class="eyebrow-label flex gap-3 m-0 mb-4">
        <span class="text-accent-ink">{props.step.num}</span>
        {props.step.label}
      </p>
      <p class="font-sans text-h3 md:text-[1.3125rem] leading-[1.5] text-fg m-0 max-w-[36rem]">
        {props.step.copy}
      </p>
      {/* No command to copy until the bridge is on npm. */}
      <Show when={props.step.command && BRIDGE_PUBLISHED}>
        <ConnectLine />
      </Show>
      <Show when={props.last}>
        <div class="flex flex-wrap items-center gap-x-6 gap-y-3 mt-10">
          <A href="/security" class="font-sans text-ui text-fg-secondary">
            What the server can and cannot see
          </A>
        </div>
      </Show>
    </div>
  );
}

/** The one line that connects Claude Code, as the setup guide gives it,
 *  labelled as the developer's route, with the way to every other app. */
function ConnectLine() {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  const line = clientSetups(origin).find((s) => s.client === "claude-code")?.snippet ?? "";
  return (
    <div class="mt-6 max-w-[36rem]">
      <p class="m-0 mb-2 font-sans text-caption text-fg-tertiary">
        In Claude Code, it's one line. For Claude Desktop and others,{" "}
        <a href="#agents" class="text-fg-secondary">
          see the setup
        </a>
        .
      </p>
      <p class="m-0 overflow-x-auto whitespace-nowrap rounded-md border border-hairline-2 bg-ink-04 px-3.5 py-3 font-mono text-[12px] text-fg-secondary">
        <span class="text-accent-ink" aria-hidden="true">
          ${" "}
        </span>
        {line}
      </p>
    </div>
  );
}

/** A narrow screen's full-screen look at the app for one step. Its own demo,
 *  set to that step, mounted when it comes near, captioned with whose vault
 *  it is. */
function PhonePreview(props: { readonly step: LandingStep }) {
  const vault = createDemoVault(props.step.scene);
  return (
    <div class="story-screen story-preview">
      <div class="glow-panel h-full flex flex-col gap-2.5 p-2.5 sm:p-4">
        <p class="eyebrow-label flex justify-between m-0 px-1" aria-hidden="true">
          <span>
            <span class="text-accent-ink">{props.step.num}</span> / 04
          </span>
          <span>{vault.owner()}</span>
        </p>
        <div class="flex-1 min-h-0">
          <DemoSlot vault={vault} />
        </div>
      </div>
    </div>
  );
}

/** Where a demo goes: an empty frame of the same size until the demo has
 *  loaded, so nothing on the page moves when it arrives. */
function DemoSlot(props: { readonly vault: DemoVault }) {
  let slot: HTMLDivElement | undefined;
  const [near, setNear] = createSignal(false);
  observeNear(
    () => slot,
    () => setNear(true),
  );
  const placeholder = <div class="app-frame app-demo" aria-hidden="true" />;
  return (
    <div ref={slot} class="h-full">
      <Show when={near()} fallback={placeholder}>
        <Suspense fallback={placeholder}>
          <AppDemo vault={props.vault} />
        </Suspense>
      </Show>
    </div>
  );
}

/** Jump the stage's demo to a step. */
function StepButtons(props: {
  readonly active: string;
  readonly onPick: (step: LandingStep) => void;
}) {
  return (
    <fieldset class="flex flex-wrap gap-1 m-0 p-0 border-none min-w-0">
      <legend class="sr-only">Show a step in the demo</legend>
      <For each={LANDING_STEPS}>
        {(step) => {
          const on = () => props.active === step.scene;
          return (
            <button
              type="button"
              aria-pressed={on()}
              class="inline-flex items-center gap-2 h-9 px-3 rounded-md border-none bg-transparent font-mono text-[11px] uppercase tracking-[0.08em] cursor-pointer transition-colors duration-fast ease-superstow hover:text-fg focus-ring"
              classList={{
                "text-fg shadow-[inset_0_-1px_0_var(--accent-ink)]": on(),
                "text-fg-tertiary": !on(),
              }}
              onClick={() => props.onPick(step)}
            >
              <span class="text-accent-ink">{step.num}</span>
              {step.short}
            </button>
          );
        }}
      </For>
    </fieldset>
  );
}
