import type { DemoScene } from "@/components/site/demo/demo-data";

/**
 * The four steps the landing page walks through, one per demo scene. One
 * table, read by the desktop sections, the phone screens and the step
 * buttons, so the words are written once.
 */
export type LandingStep = {
  readonly scene: DemoScene;
  readonly num: string;
  /** The short name, on the step buttons and over a phone preview. */
  readonly short: string;
  /** The section label. */
  readonly label: string;
  readonly copy: string;
  /** Show the one line that connects an agent under the copy. */
  readonly command?: boolean;
};

export const LANDING_STEPS: ReadonlyArray<LandingStep> = [
  {
    scene: "private",
    num: "01",
    short: "Private",
    label: "Private by default",
    copy: "A new note is yours alone. Text, titles and folder names are sealed in your browser before they leave it. Our server stores bytes it cannot read, and an agent cannot even tell a private note exists.",
  },
  {
    scene: "shared",
    num: "02",
    short: "Shared",
    label: "Shared on purpose",
    copy: "Pick a folder and share it. Add Remstow to your agent with one line, check the code it shows matches, and approve. A small bridge on your own computer decrypts what you shared, and nothing else.",
    command: true,
  },
  {
    scene: "proposed",
    num: "03",
    short: "Proposed",
    label: "Agents propose, you decide",
    copy: "When an agent edits a shared note, the change waits for you, marked line by line, with which agent and model wrote it. Accept it, edit it, or throw it away.",
  },
  {
    scene: "trusted",
    num: "04",
    short: "Trusted",
    label: "Trusted, where you say so",
    copy: "For a scratch folder you do not need to review, mark it trusted. On a paid plan, agents write straight in, and every note they write says which agent and model wrote it. On the free plan, their writes come to you for review.",
  },
];

/** Whether to hold still: the system setting, or the app's own "always
 *  reduce" preference (which sets data-reduce-motion on the root). */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.dataset.reduceMotion === "always") return true;
  return typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}
