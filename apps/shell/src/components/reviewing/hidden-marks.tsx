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

// A word set apart from its neighbours, so right-to-left letters and digits
// cannot carry it past another word: the words show in the order saved.
const WORD = "[unicode-bidi:isolate]";

/** Text with each run of non-spaces as an isolate of its own. */
function isolateWords(text: string): JSX.Element {
  return text.split(/(\s+)/).map((piece) =>
    piece === "" || /^\s+$/.test(piece) ? (
      piece
    ) : (
      <span class={WORD} data-word="">
        {piece}
      </span>
    ),
  );
}

/** Revealed parts of an agent's text, with each mark drawn as a box. With
 *  `words`, each word of the plain text is isolated too. */
export function showHidden(
  parts: ReadonlyArray<Revealed>,
  options: { readonly words?: boolean } = {},
): JSX.Element {
  return parts.map((part) => {
    if (typeof part === "string") return options.words ? isolateWords(part) : part;
    hookCopy();
    return part.kind === "mixed" ? (
      <abbr class={`${MIXED} ${WORD}`} title={part.title} data-mixed="">
        {part.text}
      </abbr>
    ) : (
      <abbr class={MARK} dir="ltr" title={part.title} data-hidden={encode(part.text)}>
        {part.label}
      </abbr>
    );
  });
}

/** An agent's text with its hidden characters drawn as marks. */
export function showText(
  text: string,
  options?: RevealOptions & { readonly words?: boolean },
): JSX.Element {
  return showHidden(revealer(text, options)(), options);
}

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

/** A copied piece of the page as plain text: marks as their characters, and
 *  what a copy leaves out (line numbers, signs, words for a screen reader)
 *  left out. */
function plainText(node: Node, out: string[]): void {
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
    if (child.getAttribute("aria-hidden") === "true" || child.classList.contains("select-none")) {
      continue;
    }
    plainText(child, out);
    if (BLOCKS.has(child.tagName) && !out.at(-1)?.endsWith("\n")) out.push("\n");
  }
}

function copyOriginal(event: ClipboardEvent): void {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || !event.clipboardData) return;
  const out: string[] = [];
  let marked = false;
  for (let r = 0; r < selection.rangeCount; r++) {
    const range = selection.getRangeAt(r);
    const within = range.commonAncestorContainer;
    // A selection inside one mark's name copies its characters.
    const mark = (within instanceof Element ? within : within.parentElement)?.closest(
      "[data-hidden]",
    );
    if (mark) {
      out.push(decode(mark.getAttribute("data-hidden") ?? ""));
      marked = true;
      continue;
    }
    const piece = range.cloneContents();
    marked ||= piece.querySelector("[data-hidden]") !== null;
    plainText(piece, out);
  }
  // Without marks, the browser's own copy is the same text and keeps more.
  if (!marked) return;
  event.clipboardData.setData("text/plain", out.join("").replace(/\n$/, ""));
  event.preventDefault();
}
