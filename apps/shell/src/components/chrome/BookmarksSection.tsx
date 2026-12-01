import { createMemo, createSignal, For, Show } from "solid-js";
import type { NoteMetadata } from "@/lib/api/types";
import { folderLabel, noteDisplayName } from "@/lib/notes/display-name";
import { isUnderPath, rewriteDescendantPath } from "@/lib/notes/paths";
import { applyBookmarks, type Bookmark, bookmarkKey, getBookmarks } from "@/lib/theme";

/** A bookmark paired with the label its row shows. */
export type ResolvedBookmark = { bookmark: Bookmark; label: string };

/** The explorer's bookmarks, kept on this device like the open-folder set. */
export function useBookmarks(notesById: () => ReadonlyMap<string, NoteMetadata>) {
  const [bookmarks, setBookmarks] = createSignal<ReadonlyArray<Bookmark>>(getBookmarks());
  const bookmarkKeys = createMemo(() => new Set(bookmarks().map(bookmarkKey)));

  function toggleBookmark(b: Bookmark) {
    const key = bookmarkKey(b);
    const next = bookmarkKeys().has(key)
      ? bookmarks().filter((x) => bookmarkKey(x) !== key)
      : [...bookmarks(), b];
    setBookmarks(next);
    applyBookmarks(next);
  }

  /** A folder moved: bookmarks at or under it keep pointing at it. */
  function moveFolderBookmarks(from: string, to: string) {
    if (!bookmarks().some((b) => b.kind === "folder" && isUnderPath(b.folderPath, from))) return;
    const next = bookmarks().map((b) =>
      b.kind === "folder" && isUnderPath(b.folderPath, from)
        ? { ...b, folderPath: rewriteDescendantPath(b.folderPath, from, to) ?? to }
        : b,
    );
    setBookmarks(next);
    applyBookmarks(next);
  }

  /**
   * Bookmarks with something to render. A note whose id no longer resolves is
   * dropped rather than shown as a dead row: the note was deleted, and a
   * bookmark to it is a bookmark to nothing.
   */
  const resolvedBookmarks = createMemo<ReadonlyArray<ResolvedBookmark>>(() =>
    bookmarks().flatMap((bookmark): ResolvedBookmark[] => {
      if (bookmark.kind === "folder") {
        const label = folderLabel(bookmark.folderPath);
        return [{ bookmark, label }];
      }
      const note = notesById().get(bookmark.noteId);
      return note ? [{ bookmark, label: noteDisplayName(note) }] : [];
    }),
  );

  return { bookmarkKeys, toggleBookmark, moveFolderBookmarks, resolvedBookmarks };
}

/** The bookmarks above the tree. Absent when there are none. */
export function BookmarksSection(props: {
  entries: ReadonlyArray<ResolvedBookmark>;
  onOpen: (bookmark: Bookmark) => void;
  onRemove: (bookmark: Bookmark) => void;
}) {
  return (
    <Show when={props.entries.length > 0}>
      <div class="mx-2 mb-[10px]" data-testid="bookmarks-section">
        <span class="eyebrow-label px-1">bookmarks</span>
        <ul class="list-none pl-0 m-0 flex flex-col">
          <For each={props.entries}>
            {(entry) => (
              <li class="flex items-center group">
                <button
                  type="button"
                  class="flex-1 text-left px-1 py-1 font-sans text-[13px] text-fg-secondary hover:text-fg rounded-sm hover:bg-ink-04 truncate"
                  onClick={() => props.onOpen(entry.bookmark)}
                  data-testid={`bookmark-${bookmarkKey(entry.bookmark)}`}
                  title={entry.label}
                >
                  <span
                    aria-hidden="true"
                    class={`icon-xs mr-1.5 ${entry.bookmark.kind === "folder" ? "i-iconoir-folder" : "i-iconoir-page"}`}
                  />
                  {entry.label}
                </button>
                <button
                  type="button"
                  class="opacity-0 group-hover:opacity-100 p-1 text-fg-tertiary hover:text-fg focus-ring rounded-sm"
                  aria-label={`Remove bookmark ${entry.label}`}
                  onClick={() => props.onRemove(entry.bookmark)}
                >
                  <span class="i-iconoir-xmark icon-xs" aria-hidden="true" />
                </button>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}
