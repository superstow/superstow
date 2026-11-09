/**
 * What the explorer shows when the vault has no notes: a plain sentence and
 * the two ways to start, so the empty state says what to do rather than
 * pointing at a button somewhere else.
 */
const action =
  "flex items-center gap-2 w-full px-2 py-1.5 -mx-2 rounded-md bg-transparent border-none text-left font-sans text-[12.5px] text-fg-secondary cursor-pointer transition-colors duration-fast ease-superstow hover:bg-ink-05 hover:text-fg focus-ring";

export function SidebarEmptyState(props: { onNewNote: () => void; onImport: () => void }) {
  return (
    <div class="px-4 py-2.5" data-testid="sidebar-empty">
      <p class="m-0 mb-1 font-sans text-[12.5px] text-fg-secondary">No notes yet</p>
      <p class="m-0 mb-2.5 font-sans text-[12.5px] leading-normal text-fg-tertiary">
        Start a note, or bring in a folder of markdown from another app.
      </p>
      <button type="button" class={action} onClick={props.onNewNote}>
        <span class="i-iconoir-page-plus icon-md" aria-hidden="true" />
        New note
      </button>
      <button type="button" class={action} onClick={props.onImport}>
        <span class="i-iconoir-download icon-md" aria-hidden="true" />
        Import a vault
      </button>
    </div>
  );
}

/**
 * What the explorer shows when the notes list has never loaded and the last
 * read failed. The tree is empty because nothing is known, so it must not say
 * the vault is empty: that invites an import of notes already there.
 */
export function SidebarLoadError(props: { onRetry: () => void }) {
  return (
    <div class="px-4 py-2.5" role="alert" data-testid="sidebar-load-error">
      <p class="m-0 mb-2.5 font-sans text-[12.5px] leading-normal text-fg-secondary">
        Could not load your notes.
      </p>
      <button type="button" class={action} onClick={props.onRetry}>
        <span class="i-iconoir-refresh icon-md" aria-hidden="true" />
        Try again
      </button>
    </div>
  );
}
