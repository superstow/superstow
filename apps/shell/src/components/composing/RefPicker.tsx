import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js";
import type { NoteMetadata } from "@/lib/api/types";
import { noteDisplayName } from "@/lib/notes/display-name";
import { rankByFuzzy } from "@/lib/notes/fuzzy";

type NoteItem = {
  noteId: string;
  name: string;
  sections: ReadonlyArray<{ id: string; heading: string }>;
};

type Step = { kind: "note" } | { kind: "section"; note: NoteItem };

type Props = {
  anchorRect: { left: number; bottom: number };
  query: string;
  availableNotes: ReadonlyArray<NoteMetadata>;
  /**
   * When set, the picker opens directly on the section step for this
   * note (the `#`-after-a-ref trigger), skipping note selection. Ignored
   * if the note is absent or has no sections.
   */
  initialSectionNoteId?: string;
  onInsert: (noteId: string, name: string, sectionId: string | null) => void;
  onClose: () => void;
};

const MAX_RESULTS = 20;

export function RefPicker(props: Props) {
  let pickerRef: HTMLDivElement | undefined;

  const [step, setStep] = createSignal<Step>({ kind: "note" });
  const [index, setIndex] = createSignal(0);

  // `#`-trigger: open straight on the section step for the given note.
  // Built from availableNotes directly (not the query-filtered list) so a
  // note past the result cap still resolves; bails if it has no sections.
  onMount(() => {
    const id = props.initialSectionNoteId;
    if (!id) return;
    const meta = props.availableNotes.find((n) => n.note_id === id);
    if (!meta) return;
    const sections = (meta.structure?.sections ?? [])
      .filter((s) => s.heading.length > 0)
      .map((s) => ({ id: s.id, heading: s.heading }));
    if (sections.length === 0) return;
    setStep({ kind: "section", note: { noteId: id, name: noteDisplayName(meta), sections } });
  });

  const noteItems = createMemo<ReadonlyArray<NoteItem>>(() => {
    // Empty query → recency-ranked; non-empty → fuzzy-subsequence matches
    // by score then recency. Rank the metadata (which carries updated_at),
    // then project the top results to the picker's item shape.
    return rankByFuzzy(props.availableNotes, props.query, {
      text: noteDisplayName,
      recency: (n) => Date.parse(n.updated_at),
    })
      .slice(0, MAX_RESULTS)
      .map((n) => ({
        noteId: n.note_id,
        name: noteDisplayName(n),
        sections: (n.structure?.sections ?? [])
          .filter((s) => s.heading.length > 0)
          .map((s) => ({ id: s.id, heading: s.heading })),
      }));
  });

  const visibleItems = createMemo<ReadonlyArray<{ id: string; label: string }>>(() => {
    const s = step();
    if (s.kind === "note") {
      return noteItems().map((n) => ({ id: n.noteId, label: n.name }));
    }
    return [
      { id: "", label: "No section" },
      ...s.note.sections.map((sec) => ({ id: sec.id, label: sec.heading })),
    ];
  });

  // Reset index when the item list changes (query update or step change).
  createEffect(() => {
    visibleItems();
    setIndex(0);
  });

  function pickAt(i: number) {
    const items = visibleItems();
    const item = items[i];
    if (!item) return;
    const s = step();
    if (s.kind === "note") {
      const note = noteItems()[i];
      if (!note) return;
      if (note.sections.length > 0) {
        setStep({ kind: "section", note });
      } else {
        props.onInsert(note.noteId, note.name, null);
      }
    } else {
      props.onInsert(s.note.noteId, s.note.name, item.id === "" ? null : item.id);
    }
  }

  function handleKeyDown(e: KeyboardEvent) {
    const items = visibleItems();
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      props.onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.stopPropagation();
      e.preventDefault();
      setIndex((i) => Math.min(i + 1, items.length - 1));
      return;
    }
    if (e.key === "ArrowUp") {
      e.stopPropagation();
      e.preventDefault();
      setIndex((i) => Math.max(i - 1, 0));
      return;
    }
    if (e.key === "Enter") {
      e.stopPropagation();
      e.preventDefault();
      pickAt(index());
    }
  }

  onMount(() => {
    document.addEventListener("keydown", handleKeyDown, { capture: true });

    function handleMouseDown(e: MouseEvent) {
      if (pickerRef && !pickerRef.contains(e.target as Node)) {
        props.onClose();
      }
    }
    document.addEventListener("mousedown", handleMouseDown);

    onCleanup(() => {
      document.removeEventListener("keydown", handleKeyDown, { capture: true });
      document.removeEventListener("mousedown", handleMouseDown);
    });
  });

  const currentStepNote = createMemo(() => {
    const s = step();
    return s.kind === "section" ? s.note : null;
  });

  return (
    <div
      ref={pickerRef}
      data-testid="ref-picker"
      class="fixed z-50 w-64 rounded-md border border-hairline-2 bg-surface shadow-lg py-1 font-sans text-body"
      style={{
        left: `${props.anchorRect.left}px`,
        top: `${props.anchorRect.bottom + 4}px`,
      }}
    >
      <Show when={currentStepNote()}>
        {(note) => (
          <div class="px-3 py-1.5 text-caption text-fg-tertiary border-b border-hairline-2 mb-1">
            {note().name}
          </div>
        )}
      </Show>
      <Show when={visibleItems().length === 0}>
        <div class="px-3 py-2 text-caption text-fg-tertiary">No matches</div>
      </Show>
      <For each={visibleItems()}>
        {(item, i) => (
          <button
            type="button"
            class="w-full text-left px-3 py-1.5 text-fg transition-colors"
            classList={{ "bg-surface-raised": i() === index() }}
            data-testid={`ref-picker-item-${i()}`}
            onMouseDown={(e) => {
              // Prevent the editor from losing focus.
              e.preventDefault();
              pickAt(i());
            }}
          >
            {item.label}
          </button>
        )}
      </For>
    </div>
  );
}
