/**
 * Minimal global keyboard-shortcut registry.
 *
 * Surfaces register a scope with a list of shortcuts. The scope is
 * active for the lifetime of the calling component (push on mount,
 * pop on cleanup). A single document-level keydown listener
 * dispatches against the most-recently-mounted scope. A scope that
 * passes through adds its keys to the scope below instead of hiding it.
 *
 * Suppression rules:
 *   - Skip when the focused element is editable (input, textarea,
 *     select, contenteditable) — typing should never trigger
 *     surface shortcuts. The one exception is Escape: editable
 *     elements get to handle Escape themselves first, but if they
 *     don't prevent the default the registry still falls through.
 *   - Skip the rest of typing whose field lost the focus on its own (it went
 *     from the page, or the page was drawn again): the next keys land on `body`.
 *     Until a pause, or a press or a key that says the person is done.
 *   - Skip while any dialog is open (any `aria-modal="true"` element
 *     in the document), wherever focus is. Focus can fall to `body`
 *     when the person clicks a dialog's plain text; the dialog still
 *     owns the keyboard, so surface shortcuts never leak behind it.
 *
 * Combo format: case-insensitive key names joined with `+`. Order is
 * fixed: `Shift+`, then `Alt+`, then `Mod+` (either Ctrl or Cmd, on any
 * platform), then the key itself. Examples: `j`, `Shift+D`, `?`, `Escape`,
 * `Mod+s`, `Shift+Mod+k`. There is no `Ctrl+`: Ctrl is read as `Mod`. A
 * shifted symbol is written as the character itself: `?`, never `Shift+/` or
 * `Shift+?`.
 */

import { onCleanup, onMount } from "solid-js";

export type ShortcutHandler = (event: KeyboardEvent) => void;

export type ShortcutDef = {
  /** Canonical combo, e.g. `j`, `Shift+D`, `?`. Case-insensitive. */
  readonly keys: string;
  /** Human-readable label for the shortcuts panel. */
  readonly description: string;
  /** Section heading the shortcut belongs to in the panel. */
  readonly group?: string;
  /**
   * If true, the registry calls `event.preventDefault()` after the
   * handler. Most shortcuts want this; the ones that don't (e.g. a
   * passthrough wrapper) opt out.
   */
  readonly preventDefault?: boolean;
  /**
   * If true, holding the key down runs the handler again and again, as for
   * moving through a list. Otherwise one press acts once: a held `a` must not
   * accept proposal after proposal unread.
   */
  readonly repeats?: boolean;
  readonly handler: ShortcutHandler;
};

type Scope = {
  readonly id: number;
  readonly shortcuts: ReadonlyArray<ShortcutDef>;
  readonly passThrough: boolean;
};

let nextScopeId = 1;
const scopes: Scope[] = [];
let listenerInstalled = false;

function pushScope(shortcuts: ReadonlyArray<ShortcutDef>, passThrough: boolean): Scope {
  const scope: Scope = { id: nextScopeId++, shortcuts, passThrough };
  scopes.push(scope);
  return scope;
}

function popScope(scope: Scope): void {
  const idx = scopes.findIndex((s) => s.id === scope.id);
  if (idx !== -1) scopes.splice(idx, 1);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return false;
}

/** How long after a key typed in a field the next, outside it, is still typing. */
const TYPING_CARRIES_MS = 3_000;
const DONE_TYPING = new Set(["Enter", "Escape", "Tab"]);
/** When a field was last typed in, until the person is done with it. */
let typedAt: number | null = null;

const doneTyping = (): void => {
  typedAt = null;
};

/** Whether `event` belongs to typing: in a field, or in one that lost the focus
 *  without the person leaving it. */
function isTyping(event: KeyboardEvent): boolean {
  if (isEditableTarget(event.target)) {
    typedAt = DONE_TYPING.has(event.key) ? null : Date.now();
    return true;
  }
  if (typedAt === null || event.metaKey || event.ctrlKey || event.altKey) return false;
  const carries = Date.now() - typedAt < TYPING_CARRIES_MS && !DONE_TYPING.has(event.key);
  typedAt = carries ? Date.now() : null;
  return carries;
}

/**
 * True while any dialog is open. Every document-level key handler checks this,
 * not where the key landed: focus falls to `body` when a dialog's plain text is
 * clicked, and the dialog still owns the keyboard.
 */
export function isDialogOpen(): boolean {
  return document.querySelector('[aria-modal="true"]') !== null;
}

function canonicalCombo(event: KeyboardEvent): string {
  const parts: string[] = [];
  // A shifted symbol already carries Shift in `event.key`: `?` is Shift+/ on one
  // layout and something else on another, so it is matched by the character.
  // Letters, Space and named keys do not carry it, so it is counted for them.
  const isSymbol =
    event.key.length === 1 &&
    event.key !== " " &&
    event.key.toLowerCase() === event.key.toUpperCase();
  if (event.shiftKey && !isSymbol) parts.push("Shift");
  if (event.altKey) parts.push("Alt");
  // `Mod` = Cmd on macOS, Ctrl elsewhere. Map both for matching;
  // emit the platform-appropriate label when describing combos in
  // the panel (handled separately).
  if (event.metaKey || event.ctrlKey) parts.push("Mod");
  // Use the printable key, normalised. " " (space) is rendered as
  // "Space" for the panel but matched on " " from the event.
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  parts.push(key);
  return parts.join("+").toLowerCase();
}

/** Whether `event` is the key combo `combo` (see the format above). */
export function matchesCombo(combo: string, event: KeyboardEvent): boolean {
  return combo.toLowerCase() === canonicalCombo(event);
}

function onKeydown(event: KeyboardEvent): void {
  // No scopes registered → nothing to do.
  if (scopes.length === 0) return;
  // Suppress when the user is typing into a form control or editing
  // contenteditable content. Escape still gets a chance to escape
  // text inputs at the browser level; we don't intercept it here.
  if (isTyping(event)) return;
  // Suppress while a dialog is open, wherever focus is: the dialog owns
  // its own keyboard story via the Modal primitive.
  if (isDialogOpen()) return;

  for (const def of activeShortcuts()) {
    if (matchesCombo(def.keys, event)) {
      if (def.preventDefault !== false) event.preventDefault();
      if (!event.repeat || def.repeats) def.handler(event);
      return;
    }
  }
}

function ensureListener(): void {
  if (listenerInstalled) return;
  if (typeof document === "undefined") return;
  document.addEventListener("keydown", onKeydown);
  document.addEventListener("pointerdown", doneTyping, true);
  listenerInstalled = true;
}

/**
 * Component hook: register a shortcut scope for the calling
 * component's lifetime. Pushes on mount, pops on cleanup. `passThrough`
 * leaves the keys it does not use to the scope below.
 */
export function useShortcutScope(
  shortcuts: ReadonlyArray<ShortcutDef>,
  options: { readonly passThrough?: boolean } = {},
): void {
  let scope: Scope | null = null;
  onMount(() => {
    ensureListener();
    scope = pushScope(shortcuts, options.passThrough ?? false);
  });
  onCleanup(() => {
    if (scope) popScope(scope);
    scope = null;
  });
}

/**
 * The shortcuts that answer now, first match first: the top scope's, then,
 * while a scope passes through, those of the one below. A scope that does not
 * fully owns the keyboard until it pops. The shortcuts panel renders this
 * list. Returns a snapshot at call time; callers re-read on demand.
 */
export function activeShortcuts(): ReadonlyArray<ShortcutDef> {
  const active: ShortcutDef[] = [];
  for (const scope of [...scopes].reverse()) {
    active.push(...scope.shortcuts);
    if (!scope.passThrough) break;
  }
  return active;
}

/**
 * Test-only: clear all scopes + remove the document listener. Lets
 * test beforeEach reset the registry between cases without leaking
 * state.
 */
export function _resetShortcutRegistryForTests(): void {
  scopes.length = 0;
  typedAt = null;
  if (listenerInstalled && typeof document !== "undefined") {
    document.removeEventListener("keydown", onKeydown);
    document.removeEventListener("pointerdown", doneTyping, true);
    listenerInstalled = false;
  }
}

/**
 * Detect macOS for platform-appropriate modifier glyphs. Prefers the
 * modern UA-data API where available (Chromium-based) and falls back
 * to `navigator.platform` (deprecated but still defined in Firefox
 * and Safari).
 */
function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const uaData = (navigator as { userAgentData?: { platform?: string } }).userAgentData;
  if (uaData && typeof uaData.platform === "string") {
    return /mac/i.test(uaData.platform);
  }
  // navigator.platform is deprecated but still defined in Firefox + Safari.
  return /Mac|iPhone|iPad/.test(navigator.platform);
}

/**
 * Pretty-print a combo for the shortcuts panel. Replaces `Mod` with
 * the platform-appropriate label (`⌘` on macOS, `Ctrl` elsewhere)
 * and capitalises individual keys.
 */
export function displayCombo(combo: string): string {
  const isMac = isMacPlatform();
  return combo
    .split("+")
    .map((part) => {
      if (part.toLowerCase() === "mod") return isMac ? "⌘" : "Ctrl";
      if (part.toLowerCase() === "shift") return "⇧";
      if (part.toLowerCase() === "alt") return isMac ? "⌥" : "Alt";
      if (part.toLowerCase() === " ") return "Space";
      if (part.toLowerCase() === "escape") return "Esc";
      if (part.length === 1) return part.toUpperCase();
      return part;
    })
    .join(" ");
}
