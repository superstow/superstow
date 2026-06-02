import { fireEvent, render, screen } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { RefPicker } from "@/components/composing/RefPicker";
import type { NoteMetadata } from "@/lib/api/types";

const ANCHOR = { left: 0, bottom: 0 };

function makeNote(
  id: string,
  path: string | null = null,
  sections: { id: string; heading: string }[] = [],
): NoteMetadata {
  return {
    note_id: id,
    type: "capture",
    title_ciphertext: "",
    path,
    frontmatter: {},
    structure:
      sections.length > 0
        ? { sections: sections.map((s) => ({ id: s.id, heading: s.heading, paragraphs: [] })) }
        : null,
    created_at: "",
    updated_at: "",
    deleted_at: null,
  };
}

const NOTES: ReadonlyArray<NoteMetadata> = [
  makeNote("note-a", "folder/alpha"),
  makeNote("note-b", "folder/beta"),
  makeNote("note-c", "folder/gamma", [
    { id: "sec-1", heading: "Overview" },
    { id: "sec-2", heading: "Details" },
  ]),
];

describe("RefPicker", () => {
  let onInsert: Mock<(noteId: string, name: string, sectionId: string | null) => void>;
  let onClose: Mock<() => void>;

  beforeEach(() => {
    onInsert = vi.fn<(noteId: string, name: string, sectionId: string | null) => void>();
    onClose = vi.fn<() => void>();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the picker with all notes when query is empty", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    expect(screen.getByTestId("ref-picker")).toBeInTheDocument();
    expect(screen.getByTestId("ref-picker-item-0")).toHaveTextContent("alpha");
    expect(screen.getByTestId("ref-picker-item-1")).toHaveTextContent("beta");
    expect(screen.getByTestId("ref-picker-item-2")).toHaveTextContent("gamma");
  });

  it("filters notes by query (case-insensitive)", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query="AL"
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    expect(screen.getByTestId("ref-picker-item-0")).toHaveTextContent("alpha");
    expect(screen.queryByTestId("ref-picker-item-1")).toBeNull();
  });

  it("shows 'No matches' when query matches nothing", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query="zzz-nope"
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    expect(screen.getByText("No matches")).toBeInTheDocument();
    expect(screen.queryByTestId("ref-picker-item-0")).toBeNull();
  });

  it("calls onInsert with null sectionId for a note without sections", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    fireEvent.mouseDown(screen.getByTestId("ref-picker-item-0"));
    expect(onInsert).toHaveBeenCalledWith("note-a", "alpha", null);
  });

  it("transitions to section step for a note with sections", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    // gamma (index 2) has sections
    fireEvent.mouseDown(screen.getByTestId("ref-picker-item-2"));
    expect(onInsert).not.toHaveBeenCalled();
    // Should now show section step with "No section" + the two sections
    expect(screen.getByTestId("ref-picker-item-0")).toHaveTextContent("No section");
    expect(screen.getByTestId("ref-picker-item-1")).toHaveTextContent("Overview");
    expect(screen.getByTestId("ref-picker-item-2")).toHaveTextContent("Details");
  });

  it("calls onInsert with null sectionId when 'No section' is selected", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    fireEvent.mouseDown(screen.getByTestId("ref-picker-item-2"));
    fireEvent.mouseDown(screen.getByTestId("ref-picker-item-0")); // "No section"
    expect(onInsert).toHaveBeenCalledWith("note-c", "gamma", null);
  });

  it("calls onInsert with the sectionId when a specific section is selected", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    fireEvent.mouseDown(screen.getByTestId("ref-picker-item-2")); // gamma → section step
    fireEvent.mouseDown(screen.getByTestId("ref-picker-item-1")); // "Overview"
    expect(onInsert).toHaveBeenCalledWith("note-c", "gamma", "sec-1");
  });

  it("calls onClose on Escape keydown", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it("ArrowDown moves the highlighted index and Enter selects", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    fireEvent.keyDown(document, { key: "ArrowDown" });
    fireEvent.keyDown(document, { key: "Enter" });
    expect(onInsert).toHaveBeenCalledWith("note-b", "beta", null);
  });

  it("ArrowUp does not go below index 0", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    fireEvent.keyDown(document, { key: "ArrowUp" }); // already at 0, stays at 0
    fireEvent.keyDown(document, { key: "Enter" });
    expect(onInsert).toHaveBeenCalledWith("note-a", "alpha", null);
  });

  it("calls onClose when clicking outside the picker", () => {
    render(() => (
      <>
        <div data-testid="outside" />
        <RefPicker
          anchorRect={ANCHOR}
          query=""
          availableNotes={NOTES}
          onInsert={onInsert}
          onClose={onClose}
        />
      </>
    ));
    fireEvent.mouseDown(screen.getByTestId("outside"));
    expect(onClose).toHaveBeenCalled();
  });

  it("does not close when clicking inside the picker", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    fireEvent.mouseDown(screen.getByTestId("ref-picker"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("shows the note name as a section-step header", () => {
    render(() => (
      <RefPicker
        anchorRect={ANCHOR}
        query=""
        availableNotes={NOTES}
        onInsert={onInsert}
        onClose={onClose}
      />
    ));
    fireEvent.mouseDown(screen.getByTestId("ref-picker-item-2")); // gamma → section step
    expect(screen.getByText("gamma")).toBeInTheDocument();
  });

  describe("ranking (recency + fuzzy)", () => {
    function makeNoteAt(id: string, path: string, updated: string): NoteMetadata {
      return { ...makeNote(id, path), updated_at: updated };
    }

    it("orders by recency (most recent first) when the query is empty", () => {
      const notes = [
        makeNoteAt("note-a", "alpha", "2026-05-01T00:00:00Z"),
        makeNoteAt("note-b", "beta", "2026-05-20T00:00:00Z"),
        makeNoteAt("note-c", "gamma", "2026-05-10T00:00:00Z"),
      ];
      render(() => (
        <RefPicker
          anchorRect={ANCHOR}
          query=""
          availableNotes={notes}
          onInsert={onInsert}
          onClose={onClose}
        />
      ));
      expect(screen.getByTestId("ref-picker-item-0")).toHaveTextContent("beta");
      expect(screen.getByTestId("ref-picker-item-1")).toHaveTextContent("gamma");
      expect(screen.getByTestId("ref-picker-item-2")).toHaveTextContent("alpha");
    });

    it("fuzzy-matches a subsequence and ranks the stronger match first", () => {
      const notes = [
        makeNoteAt("note-1", "architecture", "2026-05-01T00:00:00Z"),
        makeNoteAt("note-2", "a-radical-choice", "2026-05-01T00:00:00Z"),
        makeNoteAt("note-3", "zebra", "2026-05-01T00:00:00Z"),
      ];
      render(() => (
        <RefPicker
          anchorRect={ANCHOR}
          query="arc"
          availableNotes={notes}
          onInsert={onInsert}
          onClose={onClose}
        />
      ));
      expect(screen.getByTestId("ref-picker-item-0")).toHaveTextContent("architecture");
      expect(screen.getByTestId("ref-picker-item-1")).toHaveTextContent("a-radical-choice");
      expect(screen.queryByTestId("ref-picker-item-2")).toBeNull(); // zebra has no 'arc' subsequence
    });
  });

  describe("initialSectionNoteId (#-trigger)", () => {
    it("opens directly on the section step for the given note", () => {
      render(() => (
        <RefPicker
          anchorRect={ANCHOR}
          query=""
          availableNotes={NOTES}
          initialSectionNoteId="note-c"
          onInsert={onInsert}
          onClose={onClose}
        />
      ));
      // No note-selection step — straight to gamma's sections.
      expect(screen.getByTestId("ref-picker-item-0")).toHaveTextContent("No section");
      expect(screen.getByTestId("ref-picker-item-1")).toHaveTextContent("Overview");
      expect(screen.getByTestId("ref-picker-item-2")).toHaveTextContent("Details");
      fireEvent.mouseDown(screen.getByTestId("ref-picker-item-1"));
      expect(onInsert).toHaveBeenCalledWith("note-c", "gamma", "sec-1");
    });

    it("falls back to the note step when the target has no sections", () => {
      render(() => (
        <RefPicker
          anchorRect={ANCHOR}
          query=""
          availableNotes={NOTES}
          initialSectionNoteId="note-a"
          onInsert={onInsert}
          onClose={onClose}
        />
      ));
      // note-a has no sections → seeding bails, normal note list shows.
      expect(screen.getByTestId("ref-picker-item-0")).toHaveTextContent("alpha");
    });
  });
});
