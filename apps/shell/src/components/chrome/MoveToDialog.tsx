import { createMemo, createSignal, For, Show } from "solid-js";
import { Modal } from "@/components/primitives/Modal";
import { rankByFuzzy } from "@/lib/notes/fuzzy";
import { createListNav } from "@/lib/ui/list-nav";

type Props = {
  /** What is being moved, for the dialog's title. */
  readonly label: string;
  /** Every folder the vault has, as paths. */
  readonly folders: ReadonlyArray<string>;
  /** Folders that may not be chosen — a folder cannot move inside itself. */
  readonly disallowed?: ReadonlySet<string>;
  /** Where it lives now, so the dialog can say "already here". */
  readonly currentFolder: string | null;
  readonly onMove: (target: string | null) => void;
  /** Create the folder and move into it. Shift+Enter on a typed path. */
  readonly onCreateAndMove: (path: string) => void;
  readonly onClose: () => void;
};

/** The vault root, which is a real destination and needs a name to pick. */
const ROOT_LABEL = "Vault root";

/**
 * Destination picker for Move to…, the keyboard-and-menu alternative to
 * dragging. Replaces the Cut/Paste pair, which only ever worked for folders
 * and did nothing on notes.
 *
 * Fuzzy, because a vault with many directories makes an alphabetical list
 * useless, and typing a path that does not exist yet offers to create it rather
 * than dead-ending — filing something somewhere new is exactly when you are
 * most likely to want a folder that is not there.
 */
export function MoveToDialog(props: Props) {
  const [query, setQuery] = createSignal("");

  const candidates = createMemo(() => {
    const disallowed = props.disallowed ?? new Set<string>();
    const usable = props.folders.filter((f) => !disallowed.has(f));
    const ranked = rankByFuzzy(usable, query(), {
      text: (f: string) => f,
      recency: () => 0,
    });
    // The root is always offered, and sorts first on an empty query so
    // "unfile this" is one keystroke away.
    return query().trim().length === 0 ? [null, ...ranked] : [...ranked, null];
  });

  // The highlight stops at either end of the list rather than wrapping.
  const nav = createListNav(() => candidates().length, { wrap: false });

  /** The typed path, when it is a plausible new folder nobody has yet. */
  const creatable = createMemo(() => {
    const q = query().trim();
    if (q.length === 0) return null;
    if (props.folders.includes(q)) return null;
    // Same shape rule the explorer's inline create uses.
    if (q.startsWith("/") || q.endsWith("/") || q.includes("//")) return null;
    return q;
  });

  const choose = (target: string | null) => {
    if (target === props.currentFolder) {
      props.onClose();
      return;
    }
    props.onMove(target);
  };

  function onKeyDown(e: KeyboardEvent) {
    // A composition's keys are the input method's, its Enter included.
    if (e.isComposing || nav.key(e)) return;
    if (e.key === "Enter") {
      e.preventDefault();
      // The Enter that opened the dialog, still held down, repeats in here.
      if (e.repeat) return;
      const target = creatable();
      if (e.shiftKey && target) props.onCreateAndMove(target);
      else choose(candidates()[nav.active()] ?? null);
    }
  }

  return (
    <Modal open onClose={props.onClose} labelledBy="move-to-title">
      <h2 id="move-to-title" class="font-serif text-h3 text-fg m-0">
        Move {props.label} to…
      </h2>
      {/* Autofocus: a picker you have to click before typing in is a picker
          that failed at being keyboard-first. */}
      <input
        autofocus
        type="text"
        class="w-full bg-transparent border-0 border-b border-hairline-1 focus:border-accent-ink outline-none font-mono text-[13px] text-fg py-2"
        placeholder="Type a folder"
        value={query()}
        onInput={(e) => {
          setQuery(e.currentTarget.value);
          nav.reset();
        }}
        onKeyDown={onKeyDown}
        data-testid="move-to-query"
        aria-label="Destination folder"
      />
      <ul
        class="list-none pl-0 m-0 max-h-[40vh] overflow-y-auto flex flex-col"
        data-testid="move-to-list"
      >
        <For each={candidates()}>
          {(folder, i) => (
            <li>
              <button
                type="button"
                class="w-full text-left px-2 py-1.5 font-mono text-[12.5px] rounded-sm hover:bg-ink-06"
                classList={{
                  "bg-ink-08 text-fg": i() === nav.active(),
                  "text-fg-secondary": i() !== nav.active(),
                }}
                onClick={() => choose(folder)}
                data-testid={`move-to-option-${folder ?? "__root__"}`}
              >
                {folder ?? ROOT_LABEL}
                <Show when={folder === props.currentFolder}>
                  <span class="text-fg-tertiary"> · already here</span>
                </Show>
              </button>
            </li>
          )}
        </For>
      </ul>
      <p class="font-sans text-caption text-fg-tertiary m-0">
        <Show when={creatable()} fallback={<>Enter to move · arrows to choose · Esc to cancel</>}>
          {(path) => (
            <>
              Shift+Enter creates <span class="font-mono text-fg-secondary">{path()}</span> and
              moves there
            </>
          )}
        </Show>
      </p>
    </Modal>
  );
}
