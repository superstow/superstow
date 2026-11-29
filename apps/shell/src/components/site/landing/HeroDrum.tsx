import { createSignal, For, onCleanup, onMount } from "solid-js";
import { prefersReducedMotion } from "./steps";

/** The agents the headline names in turn, ending on the general case. */
const WORDS: ReadonlyArray<string> = [
  "Claude.",
  "Codex.",
  "Grok.",
  "OpenCode.",
  "Cursor.",
  "your agents.",
];
const LAST = WORDS.length - 1;
/** One word cell plus the gap under it; matches .hero-drum__word in site.css. */
const WORD_PITCH_EM = 1.6;
const STEP_MS = 2200;
/** How long the roll onto the repeated first word takes, before snapping
 *  back to the real one. Matches the transition in site.css. */
const ROLL_MS = 700;

/**
 * The headline's last words, rolling through the agents Superstow works with.
 * The first word is repeated at the end of the track, so the loop always
 * rolls forward and then snaps back unseen. Screen readers get the plain
 * "your agents."; with reduced motion it simply says that and holds still.
 */
export function HeroDrum() {
  const [index, setIndex] = createSignal(LAST);
  const [snap, setSnap] = createSignal(false);

  onMount(() => {
    if (prefersReducedMotion()) return;
    // The server sent "your agents."; start the roll from the first word
    // without rolling backwards to it.
    setSnap(true);
    setIndex(0);
    let rollBack: ReturnType<typeof setTimeout> | undefined;
    const timer = setInterval(() => {
      const next = index() + 1;
      setSnap(false);
      setIndex(next);
      // Past the last word: the track now shows the copy of the first; jump
      // to the real one without a transition.
      if (next > LAST) {
        rollBack = setTimeout(() => {
          setSnap(true);
          setIndex(0);
        }, ROLL_MS);
      }
    }, STEP_MS);
    onCleanup(() => {
      clearInterval(timer);
      clearTimeout(rollBack);
    });
  });

  return (
    <>
      <span class="sr-only">your agents.</span>
      <span class="hero-drum" aria-hidden="true">
        <span
          class="hero-drum__track"
          data-snap={snap() || undefined}
          style={{ transform: `translateY(-${index() * WORD_PITCH_EM}em)` }}
        >
          <For each={[...WORDS, WORDS[0]]}>
            {(word) => <span class="hero-drum__word">{word}</span>}
          </For>
        </span>
      </span>
    </>
  );
}
