import { chainCommands, exitCode, setBlockType, toggleMark } from "prosemirror-commands";
import {
  InputRule,
  inputRules,
  textblockTypeInputRule,
  undoInputRule,
} from "prosemirror-inputrules";
import type { MarkType, NodeType, Schema } from "prosemirror-model";
import type { Command, EditorState, Plugin } from "prosemirror-state";

/**
 * Markdown-style mark affordances for the composer:
 * - Input rules turn `**bold**` and `` `code` `` into marked spans
 *   as the closing delimiter is typed.
 * - Keymap bindings (`Mod-b`, `Mod-i`, `Mod-e`) toggle the strong /
 *   em / code marks on the current selection (or on subsequent input
 *   when the selection is empty).
 *
 * `em` deliberately has no input rule — single-asterisk `*em*` would
 * collide with `**strong**` and underscore-based `_em_` triggers too
 * aggressively inside identifiers and prose. The `Mod-i` shortcut
 * covers the deliberate-toggle case.
 */

/**
 * Returns an InputRule that, when the regex matches just before the
 * cursor, replaces the full match with the captured inner text and
 * applies `markType` over that span. Trailing storedMark is cleared
 * so subsequent typing isn't carried into the mark.
 */
export function markInputRule(regexp: RegExp, markType: MarkType): InputRule {
  return new InputRule(
    regexp,
    (state, match, start, end) => {
      const inner = match[1];
      if (!inner) return null;
      const tr = state.tr;
      const fullMatch = match[0];
      const innerOffset = fullMatch.indexOf(inner);
      const innerStart = start + innerOffset;
      const innerEnd = innerStart + inner.length;
      // Delete trailing delimiter first so the leading-delimiter deletion
      // doesn't shift positions out from under it.
      if (innerEnd < end) tr.delete(innerEnd, end);
      if (innerStart > start) tr.delete(start, innerStart);
      const markEnd = start + inner.length;
      tr.addMark(start, markEnd, markType.create());
      tr.removeStoredMark(markType);
      return tr;
    },
    // Don't fire inside an existing code-marked span or a code_block:
    // typing `**foo**` inside inline code would silently strip the
    // asterisks and produce a nested code+strong region (semantically
    // wrong), and the same delimiters in a fenced code block must
    // survive as literal characters so the snippet round-trips intact.
    { inCode: false, inCodeMark: false },
  );
}

function requireMarks(schema: Schema): {
  strong: MarkType;
  em: MarkType;
  code: MarkType;
} {
  const { strong, em, code } = schema.marks;
  if (!strong || !em || !code) {
    throw new Error("composer schema is missing required marks (strong/em/code)");
  }
  return { strong, em, code };
}

/**
 * Plugin wiring the composer's markdown-style input rules.
 * Exposed as a function (not a const) so tests can build a fresh
 * plugin against the same schema without module-level singletons.
 *
 * Block rule: `# `, `## `, `### ` at the start of a textblock turns
 * the block into a heading of the matching level.
 */
export function composerInputRulesPlugin(schema: Schema): Plugin {
  const { strong, code } = requireMarks(schema);
  const heading = schema.nodes.heading;
  const codeBlock = schema.nodes.code_block;
  if (!heading) throw new Error("composer schema missing heading node");
  if (!codeBlock) throw new Error("composer schema missing code_block node");
  return inputRules({
    rules: [
      headingInputRule(heading),
      codeBlockInputRule(codeBlock),
      markInputRule(/\*\*([^*]+)\*\*$/, strong),
      markInputRule(/`([^`]+)`$/, code),
    ],
  });
}

export function headingInputRule(headingType: NodeType): InputRule {
  return textblockTypeInputRule(/^(#{1,3})\s$/, headingType, (match) => {
    const hashes = match[1];
    // Regex guarantees 1–3 hashes; this assertion just narrows the type.
    if (!hashes) throw new Error("heading input rule: empty match");
    return { level: hashes.length };
  });
}

/**
 * Typing three backticks at the start of an otherwise-empty textblock
 * converts the block into a fenced `code_block`. The literal backticks
 * are consumed as the rule fires.
 */
export function codeBlockInputRule(codeBlockType: NodeType): InputRule {
  return textblockTypeInputRule(/^```$/, codeBlockType);
}

/**
 * True if `markType` is "active" at the current selection: either the
 * selection range contains the mark, or — for an empty selection — the
 * mark is in the stored marks or at the cursor's position.
 */
function isMarkActive(state: EditorState, markType: MarkType): boolean {
  if (state.selection.empty) {
    const stored = state.storedMarks ?? state.selection.$from.marks();
    return stored.some((m) => m.type === markType);
  }
  return state.doc.rangeHasMark(state.selection.from, state.selection.to, markType);
}

/**
 * Wraps `toggleMark(markType)` with a guard that bails when `blockedBy`
 * is active on the selection. Prevents toggling `strong`/`em` onto
 * code-marked text — a state the schema forbids anyway, but bailing
 * at command time also swallows the keystroke so the browser default
 * (e.g. Firefox `Ctrl+B` → bookmarks sidebar) doesn't fire.
 *
 * Returns `true` (intentional no-op) when blocked, matching the PM
 * convention for "I handled this, just didn't dispatch."
 */
export function toggleMarkSkipIf(markType: MarkType, blockedBy: MarkType): Command {
  const inner = toggleMark(markType);
  return (state, dispatch, view) => {
    if (isMarkActive(state, blockedBy)) return true;
    return inner(state, dispatch, view);
  };
}

/**
 * Keymap bindings for mark toggles plus the conventional `Backspace`
 * binding for `undoInputRule` so a literal `**foo**` or `` `foo` ``
 * can be recovered when the input rule fires unintentionally.
 *
 * `Mod-Shift-c` is the code shortcut (matches Notion/Linear convention
 * and avoids the `Mod-e` collision with browser "use selection for find"
 * and Linux "focus search bar"). Strong/em are guarded so the user
 * can't stack them on top of a code-marked region.
 */
export function markKeymap(schema: Schema): Record<string, Command> {
  const { strong, em, code } = requireMarks(schema);
  return {
    "Mod-b": toggleMarkSkipIf(strong, code),
    "Mod-i": toggleMarkSkipIf(em, code),
    "Mod-Shift-c": toggleMark(code),
    Backspace: undoInputRule,
  };
}

/** Action handlers the composer shortcuts dispatch to (live outside the editor). */
export type ComposerShortcutHandlers = {
  onCopy: () => void;
  onCopyWithoutContent: () => void;
  onPreview: () => void;
  onFocusModel: () => void;
  onFocusFormat: () => void;
};

/**
 * Sets the current textblock to a heading of `level`, or back to a
 * paragraph if it's already that heading level — so the same chord
 * toggles the heading off. Returns false (lets the chord fall through)
 * only when neither block type applies at the selection.
 */
function toggleHeading(headingType: NodeType, paragraphType: NodeType, level: number): Command {
  return (state, dispatch, view) => {
    const block = state.selection.$from.parent;
    if (block.type === headingType && block.attrs.level === level) {
      return setBlockType(paragraphType)(state, dispatch, view);
    }
    return setBlockType(headingType, { level })(state, dispatch, view);
  };
}

/**
 * Composer keyboard model: the action-row chords (copy / copy-without-
 * content / preview), focus jumps to the model + wrapper-format
 * controls, and heading-level toggles. The action/focus chords swallow
 * the keystroke (return true) so `Mod-p` / `Mod-f` override the browser
 * print / find defaults while the editor is focused; the handlers reach
 * out to the surrounding components (the editor wires them).
 */
export function composerShortcutsKeymap(
  schema: Schema,
  handlers: ComposerShortcutHandlers,
): Record<string, Command> {
  const heading = schema.nodes.heading;
  const paragraph = schema.nodes.paragraph;
  if (!heading || !paragraph) {
    throw new Error("composer schema missing heading/paragraph node");
  }
  const fire =
    (fn: () => void): Command =>
    () => {
      fn();
      return true;
    };
  return {
    // `exitCode` first so ⌘⏎ still escapes a trailing fenced code block
    // (its only keyboard exit); it returns false outside that case, so
    // Copy fires normally everywhere else.
    "Mod-Enter": chainCommands(exitCode, fire(handlers.onCopy)),
    "Mod-Shift-Enter": fire(handlers.onCopyWithoutContent),
    "Mod-p": fire(handlers.onPreview),
    "Mod-m": fire(handlers.onFocusModel),
    "Mod-f": fire(handlers.onFocusFormat),
    "Mod-Alt-1": toggleHeading(heading, paragraph, 1),
    "Mod-Alt-2": toggleHeading(heading, paragraph, 2),
    "Mod-Alt-3": toggleHeading(heading, paragraph, 3),
  };
}
