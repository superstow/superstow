/**
 * The formatting toolbar pinned over the note, driving a real editor: it
 * reflects the selection and its buttons format the saved Markdown.
 */

import { fireEvent, render, screen } from "@solidjs/testing-library";
import { TextSelection } from "prosemirror-state";
import { onCleanup, onMount } from "solid-js";
import { afterEach, describe, expect, it } from "vitest";
import { createToolbarBinding } from "@/components/notes/EditorToolbar";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { createEditor, type EditorHandle } from "@/lib/editor/view";

let editor: EditorHandle | null = null;
let markdown = "";

afterEach(() => {
  editor = null;
  markdown = "";
});

/** A toolbar bound to an editor holding `body`, as NoteEditor wires it. */
function mount(body: string) {
  markdown = body;
  const toolbar = createToolbarBinding();
  render(() => {
    let host: HTMLDivElement | undefined;
    onMount(() => {
      if (!host) return;
      editor = createEditor({
        container: host,
        initialDoc: markdownToDoc(body),
        onChange: (doc) => {
          markdown = docToMarkdown(doc);
        },
        onStateChange: toolbar.onStateChange,
        onSaveShortcut: () => true,
      });
      toolbar.attach(editor);
    });
    onCleanup(() => {
      editor?.destroy();
      toolbar.attach(null);
    });
    return (
      <>
        {toolbar.toolbar()}
        <div class="relative">
          <div ref={host} />
          {toolbar.tableMenu()}
        </div>
      </>
    );
  });
}

/** Select from `from` to `to` (document positions). */
function select(from: number, to = from) {
  editor?.run((state, dispatch) => {
    dispatch?.(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
    return true;
  });
}

const button = (label: string) => screen.getByRole("button", { name: label });

describe("EditorToolbar", () => {
  it("bolds the selection and shows Bold as pressed", () => {
    mount("Ship on Tuesday.");
    select(9, 16);
    fireEvent.click(button("Bold"));
    expect(markdown).toBe("Ship on **Tuesday**.");
    expect(button("Bold").getAttribute("aria-pressed")).toBe("true");
  });

  it("turns a line into a heading and back", () => {
    mount("Plan");
    select(3);
    fireEvent.click(button("Heading 2"));
    expect(markdown).toBe("## Plan");
    fireEvent.click(button("Heading 2"));
    expect(markdown).toBe("Plan");
  });

  it("makes a to-do list with a dash", () => {
    mount("Write the invite email");
    select(3);
    fireEvent.click(button("To-do list"));
    expect(markdown).toBe("- [ ] Write the invite email");
  });

  it("links the selection from its own field, and refuses an unsafe link", () => {
    mount("See the docs.");
    select(9, 13);
    fireEvent.click(button("Link"));
    const input = screen.getByLabelText("Link address") as HTMLInputElement;
    input.value = "javascript:alert(1)";
    fireEvent.submit(input.form as HTMLFormElement);
    expect(markdown).toBe("See the docs.");

    select(9, 13);
    fireEvent.click(button("Link"));
    const again = screen.getByLabelText("Link address") as HTMLInputElement;
    again.value = "https://example.com/docs";
    fireEvent.submit(again.form as HTMLFormElement);
    expect(markdown).toBe("See the [docs](https://example.com/docs).");
  });

  it("opens the link field with the link that is there", () => {
    mount("See the [docs](https://example.com/docs).");
    select(9, 13);
    fireEvent.click(button("Link"));
    expect((screen.getByLabelText("Link address") as HTMLInputElement).value).toBe(
      "https://example.com/docs",
    );
  });

  it("takes a link to a heading in the same note", () => {
    mount("See below.");
    select(5, 10);
    fireEvent.click(button("Link"));
    const input = screen.getByLabelText("Link address") as HTMLInputElement;
    expect(input.form?.noValidate).toBe(true);
    input.value = "#plan";
    fireEvent.submit(input.form as HTMLFormElement);
    expect(markdown).toBe("See [below](#plan).");
  });

  it("closes the link field on Escape and leaves the text alone", () => {
    mount("See the docs.");
    select(9, 13);
    fireEvent.click(button("Link"));
    fireEvent.keyDown(screen.getByLabelText("Link address"), { key: "Escape" });
    expect(screen.queryByLabelText("Link address")).toBeNull();
    expect(button("Bold")).toBeTruthy();
    expect(markdown).toBe("See the docs.");
  });

  it("edits the whole link the cursor is in, with nothing selected", () => {
    mount("See the [docs](https://example.com/docs).");
    select(11);
    fireEvent.click(button("Link"));
    const input = screen.getByLabelText("Link address") as HTMLInputElement;
    expect(input.value).toBe("https://example.com/docs");
    input.value = "https://example.com/guide";
    fireEvent.submit(input.form as HTMLFormElement);
    expect(markdown).toBe("See the [docs](https://example.com/guide).");

    select(11);
    fireEvent.click(button("Link"));
    const clear = screen.getByLabelText("Link address") as HTMLInputElement;
    clear.value = "";
    fireEvent.submit(clear.form as HTMLFormElement);
    expect(markdown).toBe("See the docs.");
  });

  it("offers no link for a bare cursor outside one", () => {
    mount("See the docs.");
    select(3);
    expect((button("Link") as HTMLButtonElement).disabled).toBe(true);
  });

  it("is one tab stop, and the arrow keys move along it", async () => {
    mount("Ship on Tuesday.");
    select(9, 16);
    await Promise.resolve();
    const stops = screen
      .getAllByRole("button")
      .filter((b) => b.closest('[role="toolbar"]') && b.tabIndex === 0);
    expect(stops).toEqual([button("Bold")]);
    button("Bold").focus();
    fireEvent.keyDown(button("Bold"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(button("Italic"));
    expect(button("Italic").tabIndex).toBe(0);
    expect(button("Bold").tabIndex).toBe(-1);
    fireEvent.keyDown(button("Italic"), { key: "Home" });
    expect(document.activeElement).toBe(button("Bold"));
  });

  it("offers the table's actions on the table, only while the cursor is in one", () => {
    mount("Intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |");
    select(3);
    expect(screen.queryByRole("button", { name: "Table options" })).toBeNull();
    // Into the first header cell: past the paragraph, then table > row > cell.
    select(7 + 3);
    // Not in the bar, where they pushed undo and redo out of reach.
    expect(screen.getByRole("toolbar").contains(button("Table options"))).toBe(false);
    // A second press on the button closes its menu, as a press does anywhere.
    const press = () => {
      fireEvent.pointerDown(button("Table options"));
      fireEvent.click(button("Table options"));
    };
    press();
    expect(screen.getByRole("menu")).toBeInTheDocument();
    press();
    expect(screen.queryByRole("menu")).toBeNull();
    press();
    fireEvent.click(screen.getByRole("menuitem", { name: "Add row below" }));
    expect(markdown.split("\n")).toHaveLength(6);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  // In a table Tab moves between cells, so the menu key is the way in from
  // the keyboard, as on an explorer row.
  it.each([
    { key: "F10", shiftKey: true },
    { key: "ContextMenu", shiftKey: false },
  ])("opens the table's actions from the keyboard ($key), and gives focus back on close", async (press) => {
    mount("Intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |");
    const surface = document.querySelector("[contenteditable]") as HTMLElement;
    select(3);
    fireEvent.keyDown(surface, press);
    expect(screen.queryByRole("menu")).toBeNull();
    select(7 + 3);
    surface.focus();
    fireEvent.keyDown(surface, press);
    const [first] = await screen.findAllByRole("menuitem");
    await Promise.resolve();
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(surface);
  });

  it("undoes from the toolbar", () => {
    mount("Ship on Tuesday.");
    select(9, 16);
    expect((button("Undo") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button("Italic"));
    expect(markdown).toBe("Ship on *Tuesday*.");
    fireEvent.click(button("Undo"));
    expect(markdown).toBe("Ship on Tuesday.");
  });
});

describe("the editor", () => {
  it("has a role and a name for assistive tech", () => {
    mount("Text.");
    const dom = document.querySelector("[contenteditable]");
    expect(dom?.getAttribute("role")).toBe("textbox");
    expect(dom?.getAttribute("aria-label")).toBe("Note text");
  });
});
