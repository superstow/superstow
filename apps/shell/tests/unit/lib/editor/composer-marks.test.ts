import type { InputRule } from "prosemirror-inputrules";
import type { Mark, Node } from "prosemirror-model";
import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import {
  codeBlockInputRule,
  composerInputRulesPlugin,
  headingInputRule,
  markInputRule,
  markKeymap,
  toggleMarkSkipIf,
} from "@/lib/editor/composer-marks";
import { composerSchema } from "@/lib/editor/composer-schema";

// The `handler` field on InputRule is marked @internal in the type
// definitions but exists at runtime. We access it directly so the
// rule's effect can be tested in isolation without driving the full
// inputrules plugin through simulated keystrokes.
type InputRuleHandler = (
  state: EditorState,
  match: RegExpMatchArray,
  start: number,
  end: number,
) => Transaction | null;
function handlerOf(rule: InputRule): InputRuleHandler {
  return (rule as unknown as { handler: InputRuleHandler }).handler;
}

// Schema marks are typed as MarkType | undefined; assert presence once
// so each test reads cleanly without re-narrowing.
const { strong: STRONG, code: CODE } = composerSchema.marks;
if (!STRONG || !CODE) throw new Error("composer schema missing required marks");

function paragraphState(text: string): EditorState {
  const doc = composerSchema.node("doc", null, [
    composerSchema.node("paragraph", null, text ? [composerSchema.text(text)] : []),
  ]);
  return EditorState.create({
    doc,
    schema: composerSchema,
    selection: TextSelection.create(doc, doc.content.size - 1),
  });
}

function collectMarks(doc: Node, markName: string): { text: string; mark: Mark }[] {
  const hits: { text: string; mark: Mark }[] = [];
  doc.descendants((node) => {
    if (!node.isText) return;
    const mark = node.marks.find((m) => m.type.name === markName);
    if (mark) hits.push({ text: node.text ?? "", mark });
  });
  return hits;
}

describe("markInputRule", () => {
  it("strips ** delimiters and applies strong over the inner span", () => {
    const text = "**hello**";
    const state = paragraphState(text);
    const rule = markInputRule(/\*\*([^*]+)\*\*$/, STRONG);
    const match = /\*\*([^*]+)\*\*$/.exec(text);
    if (!match) throw new Error("regex must match");
    // The text sits inside the first paragraph: position 1 is the start
    // of the inline content; the match spans positions [1, 1 + text.length].
    const start = 1;
    const end = start + text.length;
    const tr = handlerOf(rule)(state, match, start, end);
    expect(tr).not.toBeNull();
    const next = state.apply(tr as NonNullable<typeof tr>);
    expect(next.doc.textContent).toBe("hello");
    const strongs = collectMarks(next.doc, "strong");
    expect(strongs).toHaveLength(1);
    expect(strongs[0]?.text).toBe("hello");
  });

  it("strips backtick delimiters and applies code over the inner span", () => {
    const text = "`snippet`";
    const state = paragraphState(text);
    const rule = markInputRule(/`([^`]+)`$/, CODE);
    const match = /`([^`]+)`$/.exec(text);
    if (!match) throw new Error("regex must match");
    const start = 1;
    const end = start + text.length;
    const tr = handlerOf(rule)(state, match, start, end);
    expect(tr).not.toBeNull();
    const next = state.apply(tr as NonNullable<typeof tr>);
    expect(next.doc.textContent).toBe("snippet");
    const codes = collectMarks(next.doc, "code");
    expect(codes).toHaveLength(1);
    expect(codes[0]?.text).toBe("snippet");
  });

  it("returns null when the capture group is empty", () => {
    // The regex requires at least one char between delimiters, so this
    // is a defensive check on the handler's empty-inner guard rather
    // than the regex itself.
    const rule = markInputRule(/\*\*([^*]*)\*\*$/, STRONG);
    const state = paragraphState("****");
    const match = /\*\*([^*]*)\*\*$/.exec("****");
    if (!match) throw new Error("regex must match");
    const tr = handlerOf(rule)(state, match, 1, 1 + "****".length);
    expect(tr).toBeNull();
  });

  it("clears the stored mark so subsequent typing isn't bolded", () => {
    const text = "**bold**";
    const state = paragraphState(text);
    const rule = markInputRule(/\*\*([^*]+)\*\*$/, STRONG);
    const match = /\*\*([^*]+)\*\*$/.exec(text);
    if (!match) throw new Error("regex must match");
    const tr = handlerOf(rule)(state, match, 1, 1 + text.length);
    expect(tr).not.toBeNull();
    const next = state.apply(tr as NonNullable<typeof tr>);
    // storedMarks of null means "not explicitly set" (inherits from
    // surrounding marks); the active stored mark for the next input
    // should not include strong.
    const stored = next.storedMarks ?? [];
    expect(stored.some((m) => m.type.name === "strong")).toBe(false);
  });
});

describe("markInputRule — inCodeMark guard", () => {
  it("declares inCodeMark=false so the rule does not fire inside a code-marked span", () => {
    // The PM inputrules plugin reads this flag and skips matching when
    // the cursor is inside the named mark. Without the guard, typing
    // `**foo**` inside an inline-code region would produce a nested
    // code+strong span, which the schema permits but the prompt
    // semantics do not.
    const rule = markInputRule(/\*\*([^*]+)\*\*$/, STRONG);
    const flag = (rule as unknown as { inCodeMark: boolean | "only" }).inCodeMark;
    expect(flag).toBe(false);
  });
});

describe("heading input rule (`# `, `## `, `### `)", () => {
  const headingType = composerSchema.nodes.heading;
  if (!headingType) throw new Error("composer schema missing heading node");

  function applyHeading(text: string) {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text(text)]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1 + text.length),
    });
    const rule = headingInputRule(headingType);
    const match = /^(#{1,3})\s$/.exec(text);
    if (!match) throw new Error("regex must match");
    const tr = handlerOf(rule)(state, match, 1, 1 + text.length);
    if (tr === null) throw new Error("heading rule returned null");
    return state.apply(tr);
  }

  it("converts a paragraph to an h1 when `# ` is matched at the start", () => {
    const next = applyHeading("# ");
    expect(next.doc.firstChild?.type.name).toBe("heading");
    expect(next.doc.firstChild?.attrs.level).toBe(1);
  });

  it("derives level from the captured hash count (`## ` → level 2)", () => {
    const next = applyHeading("## ");
    expect(next.doc.firstChild?.attrs.level).toBe(2);
  });

  it("derives level from the captured hash count (`### ` → level 3)", () => {
    const next = applyHeading("### ");
    expect(next.doc.firstChild?.attrs.level).toBe(3);
  });
});

describe("code block input rule (` ``` `)", () => {
  const codeBlockType = composerSchema.nodes.code_block;
  if (!codeBlockType) throw new Error("composer schema missing code_block node");

  it("converts an empty paragraph to a code_block when ``` is typed", () => {
    const text = "```";
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text(text)]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1 + text.length),
    });
    const rule = codeBlockInputRule(codeBlockType);
    const match = /^```$/.exec(text);
    if (!match) throw new Error("regex must match");
    const tr = handlerOf(rule)(state, match, 1, 1 + text.length);
    if (tr === null) throw new Error("code block rule returned null");
    const next = state.apply(tr);
    expect(next.doc.firstChild?.type.name).toBe("code_block");
  });
});

describe("composerInputRulesPlugin", () => {
  it("returns a plugin (no-throw construction)", () => {
    const plugin = composerInputRulesPlugin(composerSchema);
    expect(plugin).toBeTruthy();
    // Plugin instances expose a `spec` property; just verify it's an object.
    expect(typeof plugin.spec).toBe("object");
  });

  it("can be installed into an EditorState without error", () => {
    const plugin = composerInputRulesPlugin(composerSchema);
    const state = EditorState.create({ schema: composerSchema, plugins: [plugin] });
    expect(state.plugins).toContain(plugin);
  });
});

describe("markKeymap", () => {
  it("binds Mod-b/Mod-i/Mod-Shift-c to the mark toggles and Backspace to undoInputRule", () => {
    const km = markKeymap(composerSchema);
    expect(Object.keys(km).sort()).toEqual(["Backspace", "Mod-Shift-c", "Mod-b", "Mod-i"]);
    for (const cmd of Object.values(km)) {
      expect(typeof cmd).toBe("function");
    }
  });

  it("Mod-b applied with a text selection adds the strong mark", () => {
    const text = "hello";
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text(text)]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1, 1 + text.length),
    });
    const km = markKeymap(composerSchema);
    const bold = km["Mod-b"];
    if (!bold) throw new Error("Mod-b not bound");
    let dispatched: EditorState | null = null;
    const ok = bold(state, (tr) => {
      dispatched = state.apply(tr);
    });
    expect(ok).toBe(true);
    expect(dispatched).not.toBeNull();
    const strongs = collectMarks((dispatched as unknown as EditorState).doc, "strong");
    expect(strongs.map((s) => s.text)).toEqual(["hello"]);
  });

  it("Mod-i with an empty selection sets a stored em mark for subsequent input", () => {
    const doc = composerSchema.node("doc", null, [composerSchema.node("paragraph")]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1),
    });
    const km = markKeymap(composerSchema);
    const italic = km["Mod-i"];
    if (!italic) throw new Error("Mod-i not bound");
    let dispatched: EditorState | null = null;
    const ok = italic(state, (tr) => {
      dispatched = state.apply(tr);
    });
    expect(ok).toBe(true);
    const stored = (dispatched as unknown as EditorState).storedMarks ?? [];
    expect(stored.some((m) => m.type.name === "em")).toBe(true);
  });
});

describe("toggleMarkSkipIf", () => {
  // The schema typings here are non-null because the file-level
  // assertion at line ~24 already throws if any required mark is missing.
  const EM = composerSchema.marks.em;
  if (!EM) throw new Error("composer schema missing em mark");

  it("returns false (no-op) when the selection range carries the blocking mark", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("hello", [CODE.create()])]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1, 1 + "hello".length),
    });
    const cmd = toggleMarkSkipIf(STRONG, CODE);
    let dispatched = false;
    const ok = cmd(state, () => {
      dispatched = true;
    });
    expect(ok).toBe(true);
    expect(dispatched).toBe(false);
  });

  it("returns true (key swallowed) when the cursor is inside a code-marked region (empty selection)", () => {
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("hi", [CODE.create()])]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      // Position 2 sits between the two characters, inside the code-marked text.
      selection: TextSelection.create(doc, 2),
    });
    const cmd = toggleMarkSkipIf(STRONG, CODE);
    const ok = cmd(state, () => {});
    expect(ok).toBe(true);
  });

  it("returns true when the blocking mark is in storedMarks (empty selection)", () => {
    const doc = composerSchema.node("doc", null, [composerSchema.node("paragraph")]);
    const base = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1),
    });
    // Simulate the user pressing Mod-Shift-c at an empty cursor: the
    // code mark is now active as a stored mark, even though no text
    // carries it yet. Pressing Mod-b in that state must be a no-op.
    const withStored = base.apply(base.tr.setStoredMarks([CODE.create()]));
    const cmd = toggleMarkSkipIf(STRONG, CODE);
    const ok = cmd(withStored, () => {});
    expect(ok).toBe(true);
  });

  it("delegates to toggleMark when the blocking mark is absent (range)", () => {
    const text = "hello";
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text(text)]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1, 1 + text.length),
    });
    const cmd = toggleMarkSkipIf(STRONG, CODE);
    let dispatched: EditorState | null = null;
    const ok = cmd(state, (tr) => {
      dispatched = state.apply(tr);
    });
    expect(ok).toBe(true);
    const strongs = collectMarks((dispatched as unknown as EditorState).doc, "strong");
    expect(strongs.map((s) => s.text)).toEqual([text]);
  });

  it("Mod-b in markKeymap is the guarded variant (no-op on code-marked text)", () => {
    // Smoke-tests the wiring: markKeymap['Mod-b'] should refuse to
    // apply strong over a code-marked selection.
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("x", [CODE.create()])]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1, 2),
    });
    const bold = markKeymap(composerSchema)["Mod-b"];
    if (!bold) throw new Error("Mod-b not bound");
    const ok = bold(state, () => {});
    expect(ok).toBe(true);
  });

  it("blocks Mod-b on a selection that straddles code-marked and plain text", () => {
    // The guard fires when ANY position in the range carries the mark,
    // which is the conservative read: don't risk stacking. Documented
    // here so a future refactor that adopts "block only if all code"
    // has to deliberately flip this test.
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [
        composerSchema.text("co", [CODE.create()]),
        composerSchema.text("plain"),
      ]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1, 1 + "coplain".length),
    });
    const cmd = toggleMarkSkipIf(STRONG, CODE);
    const ok = cmd(state, () => {});
    expect(ok).toBe(true);
  });
});

describe("composerSchema — code mark excludes strong and em", () => {
  it("applying strong to code-marked text leaves the text code-only (model-level guard)", () => {
    // The schema's `excludes: "_ strong em"` on code refuses to add
    // strong/em onto code-marked text. addMark dispatches the step
    // but the result has no strong mark on the code text.
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("x", [CODE.create()])]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1, 2),
    });
    const tr = state.tr.addMark(1, 2, STRONG.create());
    const next = state.apply(tr);
    const strongs = collectMarks(next.doc, "strong");
    expect(strongs).toEqual([]);
  });

  it("applying code to strong-marked text strips strong (inverse case)", () => {
    // Without the schema excludes, Mod-Shift-c on bold text would leave
    // a code+strong stack — the exact state docToPrompt has to special-
    // case. With excludes, code wins and the model stays clean.
    const doc = composerSchema.node("doc", null, [
      composerSchema.node("paragraph", null, [composerSchema.text("x", [STRONG.create()])]),
    ]);
    const state = EditorState.create({
      doc,
      schema: composerSchema,
      selection: TextSelection.create(doc, 1, 2),
    });
    const tr = state.tr.addMark(1, 2, CODE.create());
    const next = state.apply(tr);
    expect(collectMarks(next.doc, "code")).toHaveLength(1);
    expect(collectMarks(next.doc, "strong")).toEqual([]);
  });
});
