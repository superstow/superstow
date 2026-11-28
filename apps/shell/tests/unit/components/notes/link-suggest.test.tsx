/**
 * The list of notes under the caret while a link is typed, in the frontmatter
 * field and in the editor: a combobox the field drives with Up, Down, Enter
 * and Escape, inserting the shortest target (quoted where YAML needs it), a
 * note's headings after `#`, and an alias as shown text.
 */

import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { createSignal, onCleanup, onMount } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FrontmatterYamlField } from "@/components/notes/FrontmatterYamlField";
import {
  createLinkSuggest,
  editorSuggest,
  type LinkSuggestSource,
} from "@/components/notes/LinkSuggest";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import { schema } from "@/lib/editor/schema";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { editorPlugins } from "@/lib/editor/view";
import { sessionStore } from "@/lib/session";
import { store as fakeStore, seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

function note(id: string, path: string | null, frontmatter: Frontmatter = {}): NoteMetadata {
  return {
    note_id: id,
    path,
    frontmatter,
    structure: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
  };
}

// note-003 is a seeded note, so its text can be read for its headings.
const NOTES = [
  note("note-003", "Launch plan"),
  note("work-plan", "work/Launch plan"),
  note("price", "work/Pricing", { aliases: "Cost model" }),
];
const source: LinkSuggestSource = { notes: () => NOTES, path: () => "work/Notes" };

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  lockForTest();
});

/** Type into the text area: the whole value, the caret at its end. */
function typeInto(area: HTMLTextAreaElement, value: string) {
  area.focus();
  area.value = value;
  area.setSelectionRange(value.length, value.length);
  fireEvent.input(area);
}

function renderField() {
  const onChange = vi.fn();
  render(() => <FrontmatterYamlField frontmatter={{}} onChange={onChange} links={source} />);
  return { area: screen.getByTestId("frontmatter-yaml") as HTMLTextAreaElement, onChange };
}

const options = () => within(screen.getByRole("listbox")).getAllByRole("option");

describe("in the frontmatter field", () => {
  it("lists matching notes under `[[`, with the folder of shared names", () => {
    const { area } = renderField();
    typeInto(area, "related: [[launch");
    const listbox = screen.getByRole("listbox", { name: "Notes to link" });
    expect(listbox).toBeTruthy();
    const rows = options().map((o) => o.textContent);
    expect(rows).toHaveLength(2);
    expect(rows).toContain("Launch planwork/");
    expect(rows).toContain("Launch plantop level");
  });

  it("is a combobox the field drives", () => {
    const { area } = renderField();
    typeInto(area, "related: [[launch");
    const [first, second] = options();
    expect(area.getAttribute("aria-controls")).toBe(screen.getByRole("listbox").id);
    expect(area.getAttribute("aria-activedescendant")).toBe(first?.id);
    expect(first?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(area, { key: "ArrowDown" });
    expect(area.getAttribute("aria-activedescendant")).toBe(second?.id);
    fireEvent.keyDown(area, { key: "ArrowDown" });
    expect(area.getAttribute("aria-activedescendant")).toBe(first?.id);
    fireEvent.keyDown(area, { key: "ArrowUp" });
    expect(area.getAttribute("aria-activedescendant")).toBe(second?.id);
  });

  it("inserts the shortest target on Enter, quoted", () => {
    const { area } = renderField();
    typeInto(area, "related: [[launch");
    // From work/, the bare name is the note in work/.
    const own = options().findIndex((o) => o.textContent?.includes("work/"));
    for (let i = 0; i < own; i++) fireEvent.keyDown(area, { key: "ArrowDown" });
    fireEvent.keyDown(area, { key: "Enter" });
    expect(area.value).toBe('related: "[[Launch plan]]"');
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(area.hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("inserts the path where the bare name would name another note", () => {
    const { area } = renderField();
    typeInto(area, "related:\n  - [[launch");
    const top = options().findIndex((o) => o.textContent?.includes("top level"));
    for (let i = 0; i < top; i++) fireEvent.keyDown(area, { key: "ArrowDown" });
    fireEvent.keyDown(area, { key: "Enter" });
    expect(area.value).toBe('related:\n  - "[[/Launch plan]]"');
  });

  it("matches an alias and inserts it as shown text", () => {
    const { area } = renderField();
    typeInto(area, "cost: [[cost");
    // Beside an alias, the note it is of.
    expect(options()[0]?.textContent).toBe("Cost modelPricing");
    fireEvent.keyDown(area, { key: "Enter" });
    expect(area.value).toBe('cost: "[[Pricing|Cost model]]"');
  });

  it("closes on Escape without closing what is around it", () => {
    const { area } = renderField();
    const outside = vi.fn();
    document.addEventListener("keydown", outside);
    onCleanupDoc(() => document.removeEventListener("keydown", outside));
    typeInto(area, "related: [[launch");
    fireEvent.keyDown(area, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(outside).not.toHaveBeenCalled();
    // More typing in the same link keeps it closed.
    typeInto(area, "related: [[launc");
    expect(screen.queryByRole("listbox")).toBeNull();
    // Escape with no list open is the page's again.
    fireEvent.keyDown(area, { key: "Escape" });
    expect(outside).toHaveBeenCalledTimes(1);
  });

  it("closes when the caret leaves the link, and when the field loses focus", () => {
    const { area } = renderField();
    typeInto(area, "related: [[launch");
    area.setSelectionRange(2, 2);
    fireEvent.keyUp(area, { key: "ArrowLeft" });
    expect(screen.queryByRole("listbox")).toBeNull();
    typeInto(area, "related: [[launch");
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.blur(area);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("lists the named note's headings after `#`", async () => {
    const stored = fakeStore.notes.get("note-003");
    if (!stored) throw new Error("seed changed");
    fakeStore.notes.set("note-003", { ...stored, body: "# Goals\n\n## Risks\n\nText" });
    const { area } = renderField();
    typeInto(area, "related: [[/Launch plan#ri");
    await waitFor(() =>
      expect(screen.getByRole("listbox", { name: "Headings to link to" })).toBeTruthy(),
    );
    expect(options().map((o) => o.textContent)).toEqual(["Risks"]);
    fireEvent.keyDown(area, { key: "Enter" });
    expect(area.value).toBe('related: "[[/Launch plan#Risks]]"');
  });

  it("keeps the highlight on a row that is there when the list gets shorter", () => {
    const [notes, setNotes] = createSignal<ReadonlyArray<NoteMetadata>>(NOTES);
    render(() => (
      <FrontmatterYamlField
        frontmatter={{}}
        onChange={() => {}}
        links={{ notes, path: () => "work/Notes" }}
      />
    ));
    const area = screen.getByTestId("frontmatter-yaml") as HTMLTextAreaElement;
    typeInto(area, "related: [[");
    expect(options()).toHaveLength(3);
    fireEvent.keyDown(area, { key: "ArrowDown" });
    fireEvent.keyDown(area, { key: "ArrowDown" });
    // A sync drops two notes while the list is open on the third row.
    setNotes(NOTES.filter((n) => n.note_id === "price"));
    const [only] = options();
    expect(options()).toHaveLength(1);
    expect(area.getAttribute("aria-activedescendant")).toBe(only?.id);
    expect(only?.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(area, { key: "Enter" });
    expect(area.value).toBe('related: "[[Pricing]]"');
  });

  it("picks an option by a click, keeping focus in the field", () => {
    const { area } = renderField();
    typeInto(area, "related: [[pricing");
    const option = options()[0];
    if (!option) throw new Error("no option");
    expect(fireEvent.mouseDown(option)).toBe(false);
    fireEvent.click(option);
    expect(area.value).toBe('related: "[[Pricing]]"');
  });
});

let cleanups: Array<() => void> = [];
function onCleanupDoc(f: () => void) {
  cleanups.push(f);
}
afterEach(() => {
  for (const f of cleanups) f();
  cleanups = [];
});

describe("in the editor", () => {
  function renderEditor(md: string) {
    let view!: EditorView;
    render(() => {
      const suggest = createLinkSuggest(source);
      let host!: HTMLDivElement;
      onMount(() => {
        view = new EditorView(host, {
          state: EditorState.create({
            doc: markdownToDoc(md),
            schema,
            plugins: editorPlugins(() => true, undefined, editorSuggest(suggest)),
          }),
        });
        view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
      });
      onCleanup(() => view.destroy());
      return (
        <>
          <div ref={host} />
          <suggest.List />
        </>
      );
    });
    return () => view;
  }

  function type(view: EditorView, text: string) {
    for (const ch of text) {
      const { from, to } = view.state.selection;
      const handled = view.someProp("handleTextInput", (f) =>
        f(view, from, to, ch, () => view.state.tr.insertText(ch, from, to)),
      );
      if (!handled) view.dispatch(view.state.tr.insertText(ch, from, to));
    }
  }

  function press(view: EditorView, key: string) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    return view.someProp("handleKeyDown", (f) => f(view, event)) ?? false;
  }

  it("lists notes as a link is typed and makes the choice a link", () => {
    const view = renderEditor("See");
    type(view(), " [[pric");
    expect(options().map((o) => o.textContent)).toEqual(["Pricing"]);
    expect(view().dom.getAttribute("aria-activedescendant")).toBe(options()[0]?.id);
    expect(press(view(), "Enter")).toBe(true);
    expect(docToMarkdown(view().state.doc)).toBe("See [[Pricing]]");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("closes on Escape without it reaching the page around the editor", () => {
    const view = renderEditor("See");
    const outside = vi.fn();
    document.addEventListener("keydown", outside);
    onCleanupDoc(() => document.removeEventListener("keydown", outside));
    type(view(), " [[pric");
    expect(screen.getByRole("listbox")).toBeTruthy();
    // A real key event on the editor, as the drawer's document listener sees.
    fireEvent.keyDown(view().dom, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(outside).not.toHaveBeenCalled();
    // With no list open, Escape is the page's again.
    fireEvent.keyDown(view().dom, { key: "Escape" });
    expect(outside).toHaveBeenCalledTimes(1);
  });

  it("leaves Enter to the editor once the list is closed", () => {
    const view = renderEditor("See");
    type(view(), " [[pric");
    expect(press(view(), "Escape")).toBe(true);
    expect(screen.queryByRole("listbox")).toBeNull();
    // Enter splits the paragraph, as it does anywhere else.
    expect(press(view(), "Enter")).toBe(true);
    expect(view().state.doc.childCount).toBe(2);
    expect(docToMarkdown(view().state.doc)).not.toContain("[[Pricing]]");
  });
});
