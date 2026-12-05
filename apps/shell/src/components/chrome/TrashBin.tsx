import { For, Show } from "solid-js";
import { counted } from "@/lib/notes/explorer-actions";
import { rowsGoingWith } from "@/lib/notes/trash";
import type { TrashItem } from "@/lib/notes/tree";
import { createArmedAction } from "@/lib/ui/armed-action";

/** The armed-action key for "Empty trash"; a bin row's key is `trashItemKey`. */
const EMPTY_TRASH_KEY = "empty-trash";

/** One key per bin row. A folder and a note can share a path, so the kind leads. */
function trashItemKey(item: TrashItem): string {
  return item.kind === "folder" ? `folder:${item.path}` : `note:${item.note_id}`;
}

/**
 * The two-click purge the bin's buttons share. Made by the explorer rather
 * than the bin, so a purge under way still shows when the bin is shown again.
 */
export function useTrashPurge(
  trash: () => ReadonlyArray<TrashItem>,
  purgeRows: (rows: ReadonlyArray<TrashItem>, failure: string) => Promise<void>,
) {
  // The rows a purge button takes, read when it arms: what its label counts.
  function rowsFor(key: string): ReadonlyArray<TrashItem> {
    const bin = trash();
    if (key === EMPTY_TRASH_KEY) return bin;
    const item = bin.find((t) => trashItemKey(t) === key);
    return item ? rowsGoingWith(bin, item) : [];
  }

  // Of the rows taken when it armed, those still in the bin: a note restored
  // meanwhile is live again and must not go.
  function stillInBin(rows: ReadonlyArray<TrashItem>): ReadonlyArray<TrashItem> {
    const bin = new Set(trash().map(trashItemKey));
    return rows.filter((t) => bin.has(trashItemKey(t)));
  }

  // Deleting for good takes a second click: the first arms the button, and
  // Escape, the pointer or focus leaving, or a few seconds disarm it. One
  // target is armed at a time, a bin row or the whole bin, and every purge
  // button waits while one runs. What goes is taken when it arms, so a note
  // trashed meanwhile stays. The purges report their own failures
  // (setMutationError), so the helper's message never shows.
  const purge = createArmedAction(
    (key, rows: ReadonlyArray<TrashItem>) =>
      purgeRows(
        stillInBin(rows),
        key === EMPTY_TRASH_KEY ? "Empty trash failed." : "Delete permanently failed.",
      ),
    "Delete failed.",
    rowsFor,
  );
  const purging = () => purge.pendingId() !== null;
  /** How many rows the armed `key` takes (only those of `kind`, given one); 0 when not armed. */
  const armedCount = (key: string, kind?: TrashItem["kind"]) =>
    purge.armedId() === key
      ? (purge.held() ?? []).filter((t) => kind === undefined || t.kind === kind).length
      : 0;
  // Spread on a purge button, so each way of moving away disarms only it.
  // Escape is the helper's: it hears it wherever focus is, and stops it there.
  const disarmOn = (key: string) => ({
    onMouseLeave: () => purge.disarm(key),
    onBlur: () => purge.disarm(key),
  });

  return { purge, purging, armedCount, disarmOn };
}

export type TrashPurge = ReturnType<typeof useTrashPurge>;

/** The trash bin the explorer shows in place of the tree. */
export function TrashBin(props: {
  items: ReadonlyArray<TrashItem>;
  purge: TrashPurge;
  onBack: () => void;
  onRestoreNote: (noteId: string) => void;
  onRestoreFolder: (folderPath: string) => void;
}) {
  const { purge, purging, armedCount, disarmOn } = props.purge;

  const renderTrash = (items: ReadonlyArray<TrashItem>) => (
    <div class="flex flex-col">
      <For each={items}>
        {(item) => {
          const isFolder = item.kind === "folder";
          const name = isFolder ? item.path : item.name;
          const key = trashItemKey(item);
          const armed = () => purge.armedId() === key;
          // A folder's trashed notes go with it, so its armed label counts them.
          const notesGoing = () => (isFolder ? armedCount(key, "note") : 0);
          // What the armed button says. Its accessible name starts with the same
          // words, so a voice-control user can say what they see.
          const armedText = () => {
            if (!isFolder) return "Delete forever?";
            const n = notesGoing();
            return `Delete folder${n > 0 ? ` and ${counted(n, "note")}` : ""} forever?`;
          };
          return (
            <div class="group flex items-center gap-1 px-2 py-1">
              <span
                class="font-mono text-fg-tertiary mr-1"
                classList={{
                  "i-iconoir-folder icon-sm": isFolder,
                  "i-iconoir-page icon-sm": !isFolder,
                }}
                aria-hidden="true"
              />
              <span class="flex-1 truncate font-sans text-caption text-fg">{name}</span>
              <div class="flex items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-fast">
                <button
                  type="button"
                  class="inline-flex p-[3px] rounded-sm border-none bg-transparent text-fg-tertiary hover:text-fg focus-ring"
                  title="Restore"
                  aria-label={`Restore ${name}`}
                  onClick={() =>
                    isFolder
                      ? void props.onRestoreFolder(item.path)
                      : void props.onRestoreNote(item.note_id)
                  }
                >
                  <span class="i-iconoir-undo icon-xs" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  class="inline-flex p-[3px] rounded-sm border-none bg-transparent text-danger hover:text-danger focus-ring"
                  title={armed() ? "Click again to confirm" : "Delete permanently"}
                  aria-label={armed() ? `${armedText()} (${name})` : `Delete ${name} permanently`}
                  disabled={purging()}
                  onClick={() => purge.click(key)}
                  {...disarmOn(key)}
                >
                  <Show
                    when={armed()}
                    fallback={<span class="i-iconoir-trash icon-xs" aria-hidden="true" />}
                  >
                    {/* Wraps rather than running past the narrow explorer: the
                        warning is the part that has to show. */}
                    <span class="px-0.5 font-sans text-caption leading-tight text-left">
                      {armedText()}
                    </span>
                  </Show>
                </button>
              </div>
            </div>
          );
        }}
      </For>
    </div>
  );

  return (
    <div class="flex flex-col gap-2 px-3 py-1">
      <div class="flex items-center justify-between gap-2">
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            class="inline-flex p-[3px] rounded-sm border-none bg-transparent text-fg-tertiary hover:text-fg focus-ring"
            title="Back to notes"
            aria-label="Back to notes"
            onClick={() => props.onBack()}
          >
            <span class="i-iconoir-arrow-left icon-sm" aria-hidden="true" />
          </button>
          <span class="font-sans text-sm font-medium text-fg">Trash</span>
          <span class="truncate font-mono text-caption text-fg-tertiary tabular-nums">
            {counted(props.items.length, "item")}
          </span>
        </div>
        <Show when={props.items.length > 0}>
          <button
            type="button"
            class="font-sans text-caption text-danger hover:text-danger bg-transparent border-none cursor-pointer whitespace-nowrap focus-ring"
            disabled={purging()}
            onClick={() => purge.click(EMPTY_TRASH_KEY)}
            {...disarmOn(EMPTY_TRASH_KEY)}
          >
            {purge.pendingId() === EMPTY_TRASH_KEY
              ? "Emptying…"
              : purge.armedId() === EMPTY_TRASH_KEY
                ? `Delete ${counted(armedCount(EMPTY_TRASH_KEY), "item")} forever?`
                : "Empty trash"}
          </button>
        </Show>
      </div>
      <Show
        when={props.items.length > 0}
        fallback={
          <p class="py-2 font-sans text-caption text-fg-tertiary italic">Trash is empty.</p>
        }
      >
        {renderTrash(props.items)}
      </Show>
    </div>
  );
}
