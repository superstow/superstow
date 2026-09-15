import type { Command } from "prosemirror-state";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { describe, expect, it, vi } from "vitest";
import {
  type ComposerShortcutHandlers,
  composerShortcutsKeymap,
} from "@/lib/editor/composer-marks";
import { composerSchema } from "@/lib/editor/composer-schema";

// Index access on the keymap record is `Command | undefined` under
// noUncheckedIndexedAccess; assert presence so call sites stay terse.
function bind(handlers: ComposerShortcutHandlers, key: string): Command {
  const cmd = composerShortcutsKeymap(composerSchema, handlers)[key];
  if (!cmd) throw new Error(`shortcut not bound: ${key}`);
  return cmd;
}

function noopHandlers(): ComposerShortcutHandlers {
  return {
    onCopy: vi.fn(),
    onCopyWithoutContent: vi.fn(),
    onPreview: vi.fn(),
    onFocusModel: vi.fn(),
    onFocusFormat: vi.fn(),
  };
}

// A state whose selection sits inside a single paragraph of `text`.
function paragraphState(text: string): EditorState {
  const doc = composerSchema.node("doc", null, [
    composerSchema.node("paragraph", null, text ? [composerSchema.text(text)] : []),
  ]);
  return EditorState.create({ schema: composerSchema, doc });
}

function headingState(level: number, text: string): EditorState {
  const doc = composerSchema.node("doc", null, [
    composerSchema.node("heading", { level }, [composerSchema.text(text)]),
  ]);
  return EditorState.create({ schema: composerSchema, doc });
}

describe("composerShortcutsKeymap — action chords", () => {
  it("Mod-Enter fires copy and swallows the key", () => {
    const handlers = noopHandlers();
    expect(bind(handlers, "Mod-Enter")(paragraphState("x"))).toBe(true);
    expect(handlers.onCopy).toHaveBeenCalledOnce();
  });

  it("Mod-Shift-Enter fires copy-without-content", () => {
    const handlers = noopHandlers();
    bind(handlers, "Mod-Shift-Enter")(paragraphState("x"));
    expect(handlers.onCopyWithoutContent).toHaveBeenCalledOnce();
  });

  it("Mod-p fires preview and swallows the key (overrides browser print)", () => {
    const handlers = noopHandlers();
    expect(bind(handlers, "Mod-p")(paragraphState("x"))).toBe(true);
    expect(handlers.onPreview).toHaveBeenCalledOnce();
  });

  it("Mod-Enter inside a trailing code block escapes it instead of copying", () => {
    const handlers = noopHandlers();
    // Cursor at the end of a code_block that is the doc's last child —
    // exitCode should handle ⌘⏎ (insert a paragraph after) rather than copy.
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("code_block", null, [composerSchema.text("const x = 1;")]),
    ]);
    const state = EditorState.create({
      schema: composerSchema,
      doc,
      selection: TextSelection.atEnd(doc),
    });
    const handled = bind(handlers, "Mod-Enter")(state, () => {});
    expect(handled).toBe(true);
    expect(handlers.onCopy).not.toHaveBeenCalled();
  });

  it("Mod-m fires focus-model and Mod-f fires focus-format", () => {
    const handlers = noopHandlers();
    expect(bind(handlers, "Mod-m")(paragraphState("x"))).toBe(true);
    expect(bind(handlers, "Mod-f")(paragraphState("x"))).toBe(true);
    expect(handlers.onFocusModel).toHaveBeenCalledOnce();
    expect(handlers.onFocusFormat).toHaveBeenCalledOnce();
  });
});

describe("composerShortcutsKeymap — heading toggles", () => {
  it("Mod-Alt-1 turns a paragraph into a level-1 heading", () => {
    const state = paragraphState("title");
    let tr: Transaction | undefined;
    const handled = bind(noopHandlers(), "Mod-Alt-1")(state, (t) => {
      tr = t;
    });
    expect(handled).toBe(true);
    const next = state.apply(tr as Transaction);
    const block = next.doc.firstChild;
    expect(block?.type.name).toBe("heading");
    expect(block?.attrs.level).toBe(1);
  });

  it("Mod-Alt-2 on an existing level-2 heading reverts it to a paragraph", () => {
    const state = headingState(2, "title");
    let tr: Transaction | undefined;
    const handled = bind(noopHandlers(), "Mod-Alt-2")(state, (t) => {
      tr = t;
    });
    expect(handled).toBe(true);
    const next = state.apply(tr as Transaction);
    expect(next.doc.firstChild?.type.name).toBe("paragraph");
  });

  it("Mod-Alt-3 on a level-1 heading switches it to level 3 (not a toggle-off)", () => {
    const state = headingState(1, "title");
    let tr: Transaction | undefined;
    bind(noopHandlers(), "Mod-Alt-3")(state, (t) => {
      tr = t;
    });
    const next = state.apply(tr as Transaction);
    expect(next.doc.firstChild?.type.name).toBe("heading");
    expect(next.doc.firstChild?.attrs.level).toBe(3);
  });
});
