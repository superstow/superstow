import { createSignal } from "solid-js";
import { type EmbedText, forgetParsedEmbeds } from "@/lib/editor/embeds";
import { transport } from "@/lib/transport";

/**
 * The text of the notes embeds show. Read through the bodies search decrypts
 * (`transport.notes.textsForLinks`), so a note already read this session is
 * not fetched again and nothing new leaves the browser. Held in memory only,
 * and dropped on lock, with the editor's parsed copies.
 *
 * Every embed asking in one turn of the event loop shares one request. Text
 * held is shown as it is until the notes change (`embedTextsChanged`); the
 * next ask after that checks it again, which fetches only notes whose head
 * moved.
 */

const LOADING: EmbedText = { kind: "loading" };
const FAILED: EmbedText = { kind: "failed" };
const NONE: EmbedText = { kind: "none" };

let texts = new Map<string, EmbedText>();
/** Held, but to be checked again on the next ask. */
let stale = new Set<string>();
let queued = new Set<string>();
let asking = new Set<string>();
let scheduled = false;
/** Bumped on reset, so a read that lands after a lock is dropped. */
let session = 0;

const [version, setVersion] = createSignal(0);

/** Changes whenever text lands that differs from what was held. */
export function embedTextsVersion(): number {
  return version();
}

/** A note's text as held now: loading until it has been asked for and has
 *  landed. */
export function embedText(noteId: string): EmbedText {
  return texts.get(noteId) ?? LOADING;
}

/** Ask for these notes' text: those not held, and those held but stale. */
export function loadEmbedTexts(noteIds: Iterable<string>): void {
  for (const id of noteIds) {
    if (asking.has(id) || (texts.has(id) && !stale.has(id))) continue;
    queued.add(id);
  }
  if (queued.size === 0 || scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    void flush();
  });
}

/** The notes changed: check held text again when it is next asked for, and
 *  try again what failed. */
export function embedTextsChanged(): void {
  for (const [id, text] of texts) {
    if (text.kind === "failed") texts.delete(id);
    else stale.add(id);
  }
  // A read under way may have read the notes from before the change: what it
  // lands is checked again on the next ask too.
  for (const id of asking) stale.add(id);
}

/** Forget every note's text: the vault was locked. */
export function resetEmbedTexts(): void {
  session++;
  texts = new Map();
  stale = new Set();
  queued = new Set();
  asking = new Set();
  scheduled = false;
  forgetParsedEmbeds();
}

async function flush(): Promise<void> {
  const ids = [...queued];
  queued = new Set();
  if (ids.length === 0) return;
  const mine = session;
  for (const id of ids) {
    asking.add(id);
    stale.delete(id);
  }
  let landed: { bodies: ReadonlyMap<string, string>; complete: boolean } | null = null;
  try {
    landed = await transport.notes.textsForLinks(ids);
  } catch {
    // Locked meanwhile, or the server failed: as an incomplete read.
  }
  if (mine !== session) return;
  let changed = false;
  for (const id of ids) {
    asking.delete(id);
    const body = landed?.bodies.get(id);
    const held = texts.get(id);
    let next: EmbedText;
    if (body !== undefined) {
      next = held?.kind === "text" && held.text === body ? held : { kind: "text", text: body };
    } else if (landed?.complete) {
      next = NONE;
    } else {
      // Not fetched: what was held stays; nothing held fails.
      next = held ?? FAILED;
    }
    if (next !== held) {
      texts.set(id, next);
      changed = true;
    }
  }
  if (changed) setVersion((v) => v + 1);
}
