import { fireEvent, render, screen } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { type RefRowItem, RefsList, reorderList } from "@/components/composing/RefsList";
import type { NoteMetadata } from "@/lib/api/types";

function note(id: string, path: string): NoteMetadata {
  return {
    note_id: id,
    type: "reference",
    title_ciphertext: "",
    path,
    frontmatter: {},
    structure: null,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    deleted_at: null,
  };
}

function setup(items: RefRowItem[], available: NoteMetadata[] = []) {
  const props = {
    items,
    availableNotes: available,
    onAdd: vi.fn(),
    onRemove: vi.fn(),
    onReorder: vi.fn(),
  };
  render(() => <RefsList {...props} />);
  return props;
}

const ITEMS: RefRowItem[] = [
  { path: "@projects/index", section: null, tokens: 312 },
  { path: "@specs/data", section: "blob-types", tokens: 684 },
];

describe("RefsList", () => {
  it("renders a row per reference with path, section, and tokens", () => {
    setup(ITEMS);
    const rows = screen.getAllByTestId("ref-row");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("@projects/index");
    expect(rows[0]?.textContent).toContain("312 tk");
    expect(rows[1]?.textContent).toContain("blob-types");
  });

  it("shows a pending token placeholder while a ref resolves", () => {
    setup([{ path: "@p/x", section: null, tokens: undefined }]);
    expect(screen.getByTestId("ref-row").textContent).toContain("… tk");
  });

  it("fires onRemove for the clicked row", () => {
    const props = setup(ITEMS);
    const removeButtons = screen.getAllByLabelText("Remove reference");
    fireEvent.click(removeButtons[1] as HTMLElement);
    expect(props.onRemove).toHaveBeenCalledWith(1);
  });

  it("reorders via drag-and-drop (drag row 0 onto row 1)", () => {
    const props = setup(ITEMS);
    const rows = screen.getAllByTestId("ref-row");
    fireEvent.dragStart(rows[0] as HTMLElement);
    fireEvent.dragOver(rows[1] as HTMLElement);
    fireEvent.drop(rows[1] as HTMLElement);
    expect(props.onReorder).toHaveBeenCalledWith(0, 1);
  });

  it("opens the picker and adds the chosen note", async () => {
    const props = setup([], [note("note-1", "refs/alpha")]);
    fireEvent.click(screen.getByTestId("composer-refs-add"));
    const item = await screen.findByTestId("ref-picker-item-0");
    fireEvent.mouseDown(item);
    expect(props.onAdd).toHaveBeenCalledWith("note-1", "alpha", null);
  });
});

describe("reorderList — insert-before semantics", () => {
  it("moves an item down to before a later row (the off-by-one case)", () => {
    expect(reorderList(["A", "B", "C"], 0, 2)).toEqual(["B", "A", "C"]);
  });

  it("moves an item up to before an earlier row", () => {
    expect(reorderList(["A", "B", "C"], 2, 0)).toEqual(["C", "A", "B"]);
  });

  it("moves an item to the very end via the tail target (to === length)", () => {
    expect(reorderList(["A", "B", "C"], 0, 3)).toEqual(["B", "C", "A"]);
  });

  it("rejects a target past the tail (to > length)", () => {
    expect(reorderList(["A", "B", "C"], 0, 4)).toEqual(["A", "B", "C"]);
  });

  it("treats an adjacent downward drop as insert-before (no change)", () => {
    expect(reorderList(["A", "B"], 0, 1)).toEqual(["A", "B"]);
  });

  it("swaps on an adjacent upward drop", () => {
    expect(reorderList(["A", "B"], 1, 0)).toEqual(["B", "A"]);
  });

  it("returns the list unchanged for same-index or out-of-range moves", () => {
    expect(reorderList(["A", "B"], 1, 1)).toEqual(["A", "B"]);
    expect(reorderList(["A", "B"], 5, 0)).toEqual(["A", "B"]);
  });
});
