import type { JSX } from "solid-js";
import { type Revealed, type RevealOptions, revealer } from "@/lib/diff/hidden";

// A hidden character as a small boxed name, so the text reads as it is saved.
// Its `dir` sets it apart (an isolate), so no character moves across it.
const MARK =
  "mx-px px-[3px] rounded-sm border border-hairline-3 text-[0.75em] text-fg-tertiary no-underline [box-decoration-break:clone]";
// A word that mixes scripts, underlined as a warning; its letters are its own.
const MIXED = "underline decoration-wavy decoration-warning underline-offset-3";

/** The code points a mark stands for, as stored on it for a copy. */
const encode = (text: string) =>
  Array.from(text, (c) => (c.codePointAt(0) ?? 0).toString(16)).join(" ");
const decode = (codes: string) =>
  String.fromCodePoint(...codes.split(" ").map((code) => Number.parseInt(code, 16)));

/** Revealed parts of an agent's text, with each mark drawn as a box. */
export function showHidden(parts: ReadonlyArray<Revealed>): JSX.Element {
  return parts.map((part) => {
    if (typeof part === "string") return part;
    hookCopy();
    return part.kind === "mixed" ? (
      <abbr class={MIXED} title={part.title} data-mixed="">
        {part.text}
      </abbr>
    ) : (
      <abbr class={MARK} dir="ltr" title={part.title} data-hidden={encode(part.text)}>
        {part.label}
      </abbr>
    );
  });
}

/** Notes on an element that stands for `text` without showing it, so that a
 *  copy still has it. */
export function standsFor(text: string): { readonly "data-hidden": string } {
  hookCopy();
  return { "data-hidden": encode(text) };
}

/** An agent's text with its hidden characters drawn as marks. */
export function showText(text: string, options?: RevealOptions): JSX.Element {
  return showHidden(revealer(text, options)());
}

const MIXED_DIRECTION =
  "Mixes right-to-left and left-to-right text, so its words may show in a different order from how they are saved. Saved order shows it as saved.";

/**
 * Marks text whose words the bidi algorithm may show in a different order
 * from how they are saved: right-to-left letters with left-to-right ones or
 * digits. Left out of a copy.
 */
export function DirectionMark(): JSX.Element {
  return (
    <abbr class={`${MARK} select-none`} dir="ltr" title={MIXED_DIRECTION} data-bidi="">
      RTL+LTR
    </abbr>
  );
}

/** Shows marked text in the order it is saved, character by character. */
export function SavedOrderToggle(props: { pressed: boolean; onToggle: () => void }): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={props.pressed}
      title="Show the text left to right, in the order it is saved"
      onClick={() => props.onToggle()}
      class="shrink-0 font-sans text-[12px] px-2 py-0.5 rounded-sm border border-solid border-hairline-2 cursor-pointer bg-transparent text-fg-secondary hover:text-fg focus-ring aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
    >
      Saved order
    </button>
  );
}

/** Says that some lines of a text may show out of saved order, with the
 *  toggle that shows them as saved. */
export function DirectionNote(props: {
  pressed: boolean;
  onToggle: () => void;
  class?: string;
}): JSX.Element {
  return (
    <p
      class={`m-0 flex flex-wrap items-center gap-2 font-sans text-caption text-fg-secondary ${props.class ?? ""}`}
    >
      <DirectionMark />
      <span class="min-w-0 flex-1">
        Some lines mix right-to-left and left-to-right text, so their words may show in a different
        order from how they are saved.
      </span>
      <SavedOrderToggle pressed={props.pressed} onToggle={props.onToggle} />
    </p>
  );
}

/** The class and direction that show text in its saved order, when `on`. */
export const savedOrder = (on: boolean) =>
  on ? { class: "saved-order", dir: "ltr" as const } : { class: "", dir: undefined };

/** Each piece of a text, revealed against the whole of it, so a joiner at the
 *  edge of a piece is judged by its real neighbours. */
export function revealPieces(
  pieces: ReadonlyArray<string>,
  options?: RevealOptions,
): ReadonlyArray<ReadonlyArray<Revealed>> {
  const reveal = revealer(pieces.join(""), options);
  let at = 0;
  return pieces.map((piece) => {
    const from = at;
    at += piece.length;
    return reveal(from, at);
  });
}

// Copying text with marks in it copies what they stand for, not their names.
// One listener for the page, added with the first mark.
let copyHooked = false;
function hookCopy(): void {
  if (copyHooked || typeof document === "undefined") return;
  copyHooked = true;
  document.addEventListener("copy", copyOriginal);
}

const BLOCKS = new Set(["DIV", "P", "LI", "UL", "OL", "SECTION", "ARTICLE"]);

/** A line of a diff with its old words and its new ones in one. */
const EDITED = '[data-diff="edited"]';

/** A copied piece of the page as plain text: marks as their characters, and
 *  what a copy leaves out (labels, words for a screen reader) left out. An
 *  edited line copies as it would be, without the words it loses. */
function plainText(node: Node, out: string[], edited: boolean): void {
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      out.push(child.textContent ?? "");
      continue;
    }
    if (!(child instanceof Element)) continue;
    const hidden = child.getAttribute("data-hidden");
    if (hidden !== null) {
      out.push(decode(hidden));
      continue;
    }
    if (
      child.getAttribute("aria-hidden") === "true" ||
      child.classList.contains("select-none") ||
      child.classList.contains("sr-only") ||
      (edited && child.tagName === "DEL")
    ) {
      continue;
    }
    plainText(child, out, edited || child.matches(EDITED));
    // A line of a diff ends as one even when it is empty.
    if (child.hasAttribute("data-diff")) out.push("\n");
    else if (BLOCKS.has(child.tagName) && !out.at(-1)?.endsWith("\n")) out.push("\n");
  }
}

function copyOriginal(event: ClipboardEvent): void {
  const selection = document.getSelection();
  if (event.defaultPrevented || !selection || selection.isCollapsed || !event.clipboardData) {
    return;
  }
  const out: string[] = [];
  let marked = false;
  for (let r = 0; r < selection.rangeCount; r++) {
    const range = selection.getRangeAt(r);
    const within = range.commonAncestorContainer;
    // A selection inside one mark's name copies its characters.
    const element = within instanceof Element ? within : within.parentElement;
    const mark = element?.closest("[data-hidden]");
    if (mark) {
      out.push(decode(mark.getAttribute("data-hidden") ?? ""));
      marked = true;
      continue;
    }
    const piece = range.cloneContents();
    const edited = !!element?.closest(EDITED);
    marked ||= edited || piece.querySelector(`[data-hidden], ${EDITED}`) !== null;
    plainText(piece, out, edited);
  }
  // Without marks, the browser's own copy is the same text and keeps more.
  if (!marked) return;
  event.clipboardData.setData("text/plain", out.join("").replace(/\n$/, ""));
  event.preventDefault();
}
