import type { DemoScene } from "@/components/site/demo/demo-data";
import { SOURCE_PUBLIC } from "@/lib/site/source";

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
  /** Where to read on, under the copy. */
  readonly link?: { readonly href: string; readonly label: string };
};

export const LANDING_STEPS: ReadonlyArray<LandingStep> = [
  {
    scene: "private",
    num: "01",
    short: "Private",
    label: "Private by default",
    copy: "A new note is yours alone. Text, titles and folder names are sealed in your browser before they leave it. The server stores bytes it cannot read, and agents are never shown a private note.",
  },
  {
    scene: "shared",
    num: "02",
    short: "Shared",
    label: "Shared on purpose",
    copy: "Pick a folder and share it. Connect your agent, type the five characters it shows you, and approve. A small bridge on your computer decrypts what you shared, and nothing else.",
    link: { href: "#agents", label: "Connect your agent" },
  },
  {
    scene: "proposed",
    num: "03",
    short: "Proposed",
    label: "Agents propose, you decide",
    copy: "When an agent edits a shared note, the change waits for you, marked line by line, with which agent and model wrote it. An agent can ask to move or rename a note too. Accept it, edit it, or throw it away. So your memory stays small enough to read and trust.",
  },
  {
    scene: "trusted",
    num: "04",
    short: "Trusted",
    label: "Trusted, where you say so",
    copy: `Some folders don't need you in the loop: an agent's scratch space, benchmark runs, a weekly digest. Mark one trusted and agents write straight in, with every note stamped with the agent and model that wrote it. ${SOURCE_PUBLIC ? "Trusted needs paid time or self-hosting." : "Trusted needs paid time."}`,
    link: { href: "/security", label: "What the server can and cannot see" },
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
