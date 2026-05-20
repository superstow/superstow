import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { NoteMetadata } from "@/lib/api/types";
import { adForSnapshot, decryptEnvelope } from "@/lib/crypto";
import { extractSectionMarkdown } from "@/lib/notes/sections";
import { estimateTokens } from "./token-estimate";

/**
 * Per the composer scope spec's reference-resolution table, a single
 * inlined ref over this many tokens shows a warning chip — the content is still cached
 * and still emitted on copy-out, but the user is alerted that one ref
 * is dominating the prompt budget.
 */
export const OVERSIZED_TOKEN_THRESHOLD = 50_000;

export type ResolutionKey = string;

/**
 * State machine for a single (note, section?) lookup. Captures the
 * five user-visible outcomes the chip styling and prompt assembly
 * need to branch on.
 */
export type ResolutionState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "resolved";
      readonly content: string;
      readonly tokens: number;
      readonly oversized: boolean;
    }
  | { readonly kind: "not_found" }
  | {
      readonly kind: "section_missing";
      /** Whole-note content as fallback per the spec's reference table. */
      readonly content: string;
      readonly tokens: number;
    }
  | { readonly kind: "error" };

/**
 * Module-level resolved-content cache. Keyed by `(note_id, section_id)`
 * so two refs to different sections of the same note share fetches but
 * have independent post-extract state.
 *
 * Separate from the display-name cache in `ref-resolution.ts` — that
 * one holds only the chip's visible label and is warmed eagerly from
 * `availableNotes`. This one holds the decrypted body and runs lazily
 * (only fetches when a ref appears in a composer doc). Both invalidate
 * on the same WS `note.updated` signal, so a rename flushes both in
 * lock-step.
 *
 * Subscription model: the editor view subscribes once and re-paints
 * chip state when notified. Avoids per-chip Solid signals (which
 * would require plumbing reactive primitives into the ProseMirror
 * NodeView boundary).
 */
const cache = new Map<ResolutionKey, ResolutionState>();
const listeners = new Set<() => void>();

/**
 * Per-key generation counter. Each `ensureResolution` captures the
 * current generation at call time; `invalidateNote` bumps it. An
 * in-flight resolve compares its captured generation against the
 * current one before each `setState` and no-ops on mismatch — so an
 * invalidation that lands while a fetch is in flight cleanly
 * supersedes the stale result rather than letting it overwrite a
 * fresh state. The next `ensureResolution` (cache.has(key) is now
 * false after invalidate's delete) starts a new resolve at the
 * bumped generation.
 */
const generations = new Map<ResolutionKey, number>();
function currentGen(key: ResolutionKey): number {
  return generations.get(key) ?? 0;
}
function bumpGen(key: ResolutionKey): void {
  generations.set(key, currentGen(key) + 1);
}

export function keyFor(noteId: string, sectionId: string | null): ResolutionKey {
  return `${noteId}#${sectionId ?? ""}`;
}

/** Synchronous read. Returns null if the key has never been requested. */
export function resolutionFor(noteId: string, sectionId: string | null): ResolutionState | null {
  return cache.get(keyFor(noteId, sectionId)) ?? null;
}

export type EnsureInput = {
  readonly noteId: string;
  readonly sectionId: string | null;
  /**
   * Plaintext metadata for the target note. Null when the editor's
   * `availableNotes` doesn't contain it — treated as not-found (the
   * note isn't visible to the user's vault).
   */
  readonly meta: NoteMetadata | null;
  readonly contentKey: Uint8Array;
};

/**
 * Idempotent: if the key already has a cached state (resolved, errored,
 * or in-flight), this is a no-op. Otherwise marks it `loading`, notifies
 * subscribers, and fires the async fetch in the background.
 */
export function ensureResolution(input: EnsureInput): void {
  const key = keyFor(input.noteId, input.sectionId);
  if (cache.has(key)) return;
  const myGen = currentGen(key);
  cache.set(key, { kind: "loading" });
  notify();
  void resolve(input, key, myGen);
}

/**
 * Drops all entries for `noteId` regardless of section and bumps the
 * generation counter for each so any in-flight resolves no-op rather
 * than overwriting the fresh state. Wired to WS `note.updated` so a
 * remote rename / body edit re-fetches on next observation.
 *
 * We can't just iterate `cache.keys()` because invalidate may also
 * fire while a key is mid-resolve (cache has `loading`); both paths
 * need their generation bumped. Iterates both maps to be safe — costs
 * the same O(n) scan and the union is bounded by cache size.
 */
export function invalidateNote(noteId: string): void {
  const prefix = `${noteId}#`;
  const matched = new Set<ResolutionKey>();
  for (const k of cache.keys()) {
    if (k.startsWith(prefix)) matched.add(k);
  }
  for (const k of generations.keys()) {
    if (k.startsWith(prefix)) matched.add(k);
  }
  if (matched.size === 0) return;
  for (const k of matched) {
    cache.delete(k);
    bumpGen(k);
  }
  notify();
}

/**
 * Drop every entry. Wired to the auth/lock teardown so decrypted
 * note bodies don't outlive the user's session in the in-memory
 * cache. Out-of-this-slice integration with the sign-out path lands
 * with the next session-touching slice; for now this is the door
 * any future hook would call through.
 */
export function clearAll(): void {
  if (cache.size === 0 && generations.size === 0) return;
  for (const k of cache.keys()) bumpGen(k);
  cache.clear();
  notify();
}

export function subscribeResolution(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Test-only: clears cache + listeners so each test starts cold. */
export function _resetContentCacheForTests(): void {
  cache.clear();
  listeners.clear();
  generations.clear();
}

function notify(): void {
  for (const fn of listeners) fn();
}

async function resolve(input: EnsureInput, key: ResolutionKey, myGen: number): Promise<void> {
  // Caller-supplied `contentKey` is captured by reference; if the
  // caller ever zeroes it post-call (defensive sign-out wipe), the
  // decrypt below will fail with EnvelopeError and surface as `error`.
  // Acceptable today — sign-out also invokes `clearAll()` which bumps
  // the generation so the stale resolve's setState no-ops anyway.

  if (!input.meta || input.meta.deleted_at !== null) {
    setStateIfCurrent(key, myGen, { kind: "not_found" });
    return;
  }
  let snapshot: Awaited<ReturnType<typeof api.notes.get>>;
  try {
    snapshot = await api.notes.get(input.noteId);
  } catch (err) {
    if (err instanceof ApiErrorResponse && err.code === "not_found") {
      setStateIfCurrent(key, myGen, { kind: "not_found" });
    } else {
      setStateIfCurrent(key, myGen, { kind: "error" });
    }
    return;
  }
  if (snapshot.ciphertext === "") {
    setStateIfCurrent(key, myGen, { kind: "resolved", content: "", tokens: 0, oversized: false });
    return;
  }
  let plain: Uint8Array;
  try {
    const ad = adForSnapshot(snapshot.note_id, snapshot.snapshot_id);
    plain = decryptEnvelope(snapshot.ciphertext, input.contentKey, ad);
  } catch {
    // EnvelopeError covers bad-key / tamper / AD-mismatch; any other
    // throw lands here too. From the user's perspective they're the
    // same outcome: the note couldn't be read.
    setStateIfCurrent(key, myGen, { kind: "error" });
    return;
  }
  const body = new TextDecoder().decode(plain);

  if (input.sectionId !== null) {
    const sectionContent = extractSectionMarkdown(body, input.sectionId, input.meta.structure);
    if (sectionContent === null) {
      // Spec: section anchor not found (either id not in structure
      // or — per `extractSectionMarkdown`'s heading-text guard — the
      // structure is stale relative to the body). Fall back to the
      // whole note and flag a warning.
      const tokens = estimateTokens(body);
      setStateIfCurrent(key, myGen, { kind: "section_missing", content: body, tokens });
      return;
    }
    const tokens = estimateTokens(sectionContent);
    setStateIfCurrent(key, myGen, {
      kind: "resolved",
      content: sectionContent,
      tokens,
      oversized: tokens > OVERSIZED_TOKEN_THRESHOLD,
    });
    return;
  }

  const tokens = estimateTokens(body);
  setStateIfCurrent(key, myGen, {
    kind: "resolved",
    content: body,
    tokens,
    oversized: tokens > OVERSIZED_TOKEN_THRESHOLD,
  });
}

function setStateIfCurrent(key: ResolutionKey, myGen: number, state: ResolutionState): void {
  // If the generation has moved since this resolve started, an
  // invalidate-or-clearAll has fired and the next ensureResolution
  // (or none) owns the truth — drop this stale write on the floor.
  if (currentGen(key) !== myGen) return;
  cache.set(key, state);
  notify();
}

/**
 * Maps a resolution state to a short string suitable for a
 * `data-state` attribute on the chip. NodeView consumers read this
 * to drive styling; CSS branches off the attribute. Returns null
 * for the OK / loading states so the chip uses its default style.
 */
export function chipStateFromResolution(
  state: ResolutionState | null,
): "danger" | "warning" | null {
  if (!state) return null;
  switch (state.kind) {
    case "not_found":
    case "error":
      return "danger";
    case "section_missing":
      return "warning";
    case "resolved":
      return state.oversized ? "warning" : null;
    case "loading":
      return null;
  }
}

/**
 * Tooltip suffix per state for the chip's `title` attribute. The base
 * "Open referenced note" text comes from the NodeView; this adds the
 * state explanation so the user knows why the chip is styled the way
 * it is.
 */
export function chipTooltipSuffix(state: ResolutionState | null): string {
  if (!state) return "";
  switch (state.kind) {
    case "not_found":
      return " — note not found";
    case "error":
      return " — could not load";
    case "section_missing":
      return " — section anchor not found (using whole note)";
    case "resolved":
      return state.oversized
        ? ` — large (${state.tokens.toLocaleString()} tokens; >50K threshold)`
        : "";
    case "loading":
      return " — loading…";
  }
}
