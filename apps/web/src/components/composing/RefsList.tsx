import { createSignal, For, Show } from "solid-js";
import { CompositionSection } from "@/components/primitives/CompositionSection";
import { RefAdd } from "@/components/primitives/RefAdd";
import { RefRow } from "@/components/primitives/RefRow";
import type { NoteMetadata } from "@/lib/api/types";
import { RefPicker } from "./RefPicker";

/**
 * Move the item at `from` to sit *before* the row at `to` — the semantics
 * the drop indicator shows (a line at the top of the hovered row). `to`
 * may equal `list.length`, meaning "drop at the very end" (the tail zone).
 * Because removing the dragged item first shifts everything after it down by
 * one, a downward move (`from < to`) targets `to - 1`. Out-of-range /
 * same-index moves return the list unchanged (a fresh copy).
 */
export function reorderList<T>(list: ReadonlyArray<T>, from: number, to: number): T[] {
  const next = [...list];
  if (from === to || from < 0 || from >= next.length || to < 0 || to > next.length) {
    return next;
  }
  const [moved] = next.splice(from, 1);
  const insertAt = from < to ? to - 1 : to;
  next.splice(insertAt, 0, moved as T);
  return next;
}

/** A managed reference, resolved for display in the list. */
export type RefRowItem = {
  /** Display path, already `@`-prefixed (e.g. `@projects/mondview/index`). */
  path: string;
  /** Section anchor, or null for a whole-note reference. */
  section: string | null;
  /** Resolved token estimate, or undefined while still resolving. */
  tokens: number | undefined;
};

type Props = {
  items: ReadonlyArray<RefRowItem>;
  availableNotes: ReadonlyArray<NoteMetadata>;
  onAdd: (noteId: string, name: string, sectionId: string | null) => void;
  onRemove: (index: number) => void;
  onReorder: (from: number, to: number) => void;
};

/**
 * The composer's managed References section: a reorderable list of
 * `RefRow`s (native drag-and-drop on the grip handle) plus an
 * "Add a reference" affordance that opens the shared `RefPicker`. Pure
 * presentation + interaction — the surface owns the references data,
 * resolution, and persistence.
 */
export function RefsList(props: Props) {
  const [pickerAnchor, setPickerAnchor] = createSignal<{ left: number; bottom: number } | null>(
    null,
  );
  const [dragIndex, setDragIndex] = createSignal<number | null>(null);
  const [dropIndex, setDropIndex] = createSignal<number | null>(null);

  function openPicker(e: MouseEvent) {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setPickerAnchor({ left: rect.left, bottom: rect.bottom });
  }

  function handleInsert(noteId: string, name: string, sectionId: string | null) {
    props.onAdd(noteId, name, sectionId);
    setPickerAnchor(null);
  }

  function endDrag() {
    setDragIndex(null);
    setDropIndex(null);
  }

  function handleDrop(target: number) {
    const from = dragIndex();
    if (from !== null && from !== target) props.onReorder(from, target);
    endDrag();
  }

  const count = () => props.items.length;
  const hint = () => (count() === 0 ? "none yet" : `${count()} included · drag to reorder`);

  return (
    <div class="flex flex-col gap-3" data-testid="composer-refs">
      <CompositionSection title="References" hint={hint()} />
      <div class="flex flex-col gap-[6px]">
        <div class="flex flex-col gap-[6px]">
          <For each={props.items}>
            {(item, i) => (
              <RefRow
                path={item.path}
                section={item.section ?? undefined}
                tokens={item.tokens}
                tokenPending={item.tokens === undefined}
                draggable
                dragging={dragIndex() === i()}
                dropBefore={dropIndex() === i() && dragIndex() !== i()}
                onDragStart={(e) => {
                  setDragIndex(i());
                  if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                  setDropIndex(i());
                }}
                onDragLeave={() => {
                  if (dropIndex() === i()) setDropIndex(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDrop(i());
                }}
                onDragEnd={endDrag}
                onRemove={() => props.onRemove(i())}
              />
            )}
          </For>
          {/* Tail drop zone — only while dragging — so an item can be moved
              to the very end (the per-row targets only insert *before* a row). */}
          <Show when={dragIndex() !== null}>
            {/* biome-ignore lint/a11y/noStaticElementInteractions: drop target for native pointer DnD; reorder is pointer-only by design. */}
            <div
              class={`h-[6px] rounded-full transition-colors duration-fast ease-mondview ${
                dropIndex() === count() ? "bg-accent" : "bg-transparent"
              }`}
              data-testid="composer-refs-tail-drop"
              onDragOver={(e) => {
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                setDropIndex(count());
              }}
              onDragLeave={() => {
                if (dropIndex() === count()) setDropIndex(null);
              }}
              onDrop={(e) => {
                e.preventDefault();
                handleDrop(count());
              }}
            />
          </Show>
        </div>
        <RefAdd onClick={openPicker} data-testid="composer-refs-add" />
      </div>

      <Show when={pickerAnchor()}>
        {(anchor) => (
          <RefPicker
            anchorRect={anchor()}
            query=""
            availableNotes={props.availableNotes}
            onInsert={handleInsert}
            onClose={() => setPickerAnchor(null)}
          />
        )}
      </Show>
    </div>
  );
}
