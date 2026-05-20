import { toggleMark } from "prosemirror-commands";
import { InputRule, inputRules, undoInputRule } from "prosemirror-inputrules";
import type { MarkType, Schema } from "prosemirror-model";
import type { Command, Plugin } from "prosemirror-state";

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
    // Don't fire inside an existing code-marked span — otherwise typing
    // `**foo**` inside inline code would silently strip the asterisks
    // and produce a nested code+strong region, which is semantically
    // wrong. The same guard makes the code rule a no-op inside code,
    // which is correct (you can't nest `code` in `code`).
    { inCodeMark: false },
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
 */
export function composerInputRulesPlugin(schema: Schema): Plugin {
  const { strong, code } = requireMarks(schema);
  return inputRules({
    rules: [markInputRule(/\*\*([^*]+)\*\*$/, strong), markInputRule(/`([^`]+)`$/, code)],
  });
}

/**
 * Keymap bindings for mark toggles plus the conventional `Backspace`
 * binding for `undoInputRule` so a literal `**foo**` or `` `foo` ``
 * can be recovered when the input rule fires unintentionally.
 *
 * `Mod-Shift-c` is the code shortcut (matches Notion/Linear convention
 * and avoids the `Mod-e` collision with browser "use selection for find"
 * and Linux "focus search bar").
 */
export function markKeymap(schema: Schema): Record<string, Command> {
  const { strong, em, code } = requireMarks(schema);
  return {
    "Mod-b": toggleMark(strong),
    "Mod-i": toggleMark(em),
    "Mod-Shift-c": toggleMark(code),
    Backspace: undoInputRule,
  };
}
