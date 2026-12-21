import { useNavigate } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  on,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import type { NoteMetadata } from "@/lib/api/types";
import { displayCombo } from "@/lib/keyboard/registry";
import { noteDisplayName } from "@/lib/notes/display-name";
import { isUnderPath, parentFolder } from "@/lib/notes/paths";
import { createNotesStore, enableNotesOnClient } from "@/lib/notes/store";
import { noteHistoryHref, noteHref, useActiveNoteId } from "@/lib/routes";
import { useSessionNav } from "@/lib/session-nav";
import { applyTheme, getOpenTabs } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { createListNav } from "@/lib/ui/list-nav";

/** Something the palette can do. */
type Command = {
  readonly id: string;
  readonly label: string;
  readonly icon: string;
  /** Where it applies, shown as a chip, e.g. "in projects". */
  readonly chip?: string;
  /** Its keyboard shortcut, in the registry's combo format. */
  readonly keys?: string;
  readonly run: () => void;
};

/** One row in the list: a command or a note. */
type Option =
  | { readonly kind: "command"; readonly command: Command }
  | { readonly kind: "note"; readonly note: NoteMetadata };

const MAX_NOTES = 20;

/** The folder a path sits in, or null at the top level (a leading "/" too). */
const folderOf = (path: string | null): string | null => parentFolder(path) || null;

/** How well a name answers the query: 3 exact, 2 starts with it, 1 has it. */
function matchScore(name: string, query: string): number {
  const n = name.toLowerCase();
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  if (n === q) return 3;
  if (n.startsWith(q)) return 2;
  return n.includes(q) ? 1 : 0;
}

/** Items best match first; ties keep their order. */
function rank<T>(items: ReadonlyArray<T>, name: (item: T) => string, query: string): T[] {
  return items
    .map((item, i) => ({ item, i, score: matchScore(name(item), query) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((r) => r.item);
}

/**
 * One box for going to a note and for doing something. Mod+K or the top
 * bar's box opens it over the page: typing filters the commands and searches
 * the notes (the same search the explorer had) in one list. Up and Down move,
 * Enter opens the note or runs the command, Escape closes it and puts focus
 * back where it was. Each command shows its shortcut, so the palette teaches
 * them.
 *
 * A dialog holding a combobox and its listbox: focus stays in the field and
 * the field points at the highlighted option, so a screen reader announces it.
 */
export function CommandPalette(props: {
  /** Search only this folder; shown as a removable chip. */
  scope: string | null;
  onClose: () => void;
  /** Absent where the vault cannot be locked. */
  onLockVault?: () => void;
  /**
   * Make a note and open it. Held by the palette's host, which outlives the
   * palette: the palette closes before its command runs, and a failure is
   * still said while the workspace is open, and not once it has gone.
   */
  createNote: (folderPath: string | null, liveNotes: ReadonlyArray<NoteMetadata>) => unknown;
}) {
  const ui = useWorkspaceUi();
  const navigate = useNavigate();
  const { signOut } = useSessionNav();
  const activeNoteId = useActiveNoteId();
  const store = createNotesStore();
  onMount(() => enableNotesOnClient());

  const [query, setQuery] = createSignal("");
  const [scope, setScope] = createSignal(props.scope);
  const [found, setFound] = createSignal<ReadonlyArray<NoteMetadata>>([]);
  // The last search could not read every note (the server failed or was too slow).
  const [incomplete, setIncomplete] = createSignal(false);
  let input: HTMLInputElement | undefined;

  const byId = createMemo(() => new Map(store.allNotes().map((n) => [n.note_id, n])));
  const currentNote = createMemo(() => {
    const id = activeNoteId();
    return id ? (byId().get(id) ?? null) : null;
  });
  const here = () => folderOf(currentNote()?.path ?? null);
  const chipFor = (folder: string | null) => (folder ? `in ${folder}` : undefined);

  function close() {
    props.onClose();
  }
  /** Close first, so focus is back on the page before the command moves it. */
  function runAndClose(run: () => void) {
    close();
    run();
  }

  const commands = createMemo<ReadonlyArray<Command>>(() => {
    const note = currentNote();
    const folder = here();
    const explorer = ui?.explorerActions() ?? null;
    const explorerOpen = !(ui?.collapsed() ?? true);
    const dark = document.documentElement.dataset.theme !== "superstow-light";
    const list: Command[] = [
      {
        id: "new-note",
        label: "New note",
        icon: "i-iconoir-page-plus",
        chip: chipFor(folder),
        keys: "Mod+n",
        run: () => void props.createNote(folder, store.liveNotes()),
      },
    ];
    if (explorer) {
      list.push({
        id: "new-folder",
        label: "New folder",
        icon: "i-iconoir-folder-plus",
        chip: chipFor(folder),
        run: () => {
          if (!explorerOpen) ui?.toggleSidebar();
          explorer.newFolder(folder);
        },
      });
      if (note) {
        list.push({
          id: "move-note",
          label: "Move this note to…",
          icon: "i-iconoir-folder-settings",
          run: () => explorer.moveNote(note.note_id),
        });
      }
    }
    if (note) {
      list.push({
        id: "history",
        label: "Show history",
        icon: "i-iconoir-clock-rotate-right",
        run: () => navigate(noteHistoryHref(note.note_id)),
      });
    }
    list.push(
      {
        id: "review",
        label: "Go to review",
        icon: "i-iconoir-check-circle",
        run: () => navigate("/reviewing"),
      },
      {
        id: "review-history",
        label: "Go to reviewed proposals",
        icon: "i-iconoir-archive",
        run: () => navigate("/reviewing/history"),
      },
      {
        id: "explorer",
        label: explorerOpen ? "Hide explorer" : "Show explorer",
        icon: "i-iconoir-layout-left",
        keys: "Mod+\\",
        run: () => ui?.toggleSidebar(),
      },
    );
    if (ui?.hasFrontmatter()) {
      list.push({
        id: "frontmatter",
        label: ui.infoOpen() ? "Hide properties" : "Show properties",
        icon: "i-iconoir-layout-right",
        keys: "Mod+Shift+\\",
        run: () => ui.toggleInfo(),
      });
    }
    list.push(
      {
        id: "import",
        label: "Import or export notes",
        icon: "i-iconoir-import",
        run: () => navigate("/settings#notes"),
      },
      {
        id: "theme",
        label: dark ? "Use the light theme" : "Use the dark theme",
        icon: dark ? "i-iconoir-sun-light" : "i-iconoir-half-moon",
        run: () => applyTheme(dark ? "superstow-light" : "superstow-dark"),
      },
      {
        id: "settings",
        label: "Settings",
        icon: "i-iconoir-settings",
        run: () => navigate("/settings"),
      },
    );
    if (explorer) {
      list.push({
        id: "trash",
        label: "Open the trash",
        icon: "i-iconoir-trash",
        run: () => {
          if (!explorerOpen) ui?.toggleSidebar();
          explorer.showTrash();
        },
      });
    }
    const lock = props.onLockVault;
    if (lock) {
      list.push({ id: "lock", label: "Lock vault", icon: "i-iconoir-lock", run: lock });
      // Wherever the vault can be locked, it can be signed out of.
      list.push({
        id: "sign-out",
        label: "Sign out",
        icon: "i-iconoir-log-out",
        run: () => void signOut(),
      });
    }
    return list;
  });

  // Notes: with nothing typed, the open tabs; otherwise the explorer's search.
  createEffect(
    on([query, scope], ([q, s]) => {
      if (!q.trim()) {
        const tabs = getOpenTabs()
          .map((id) => byId().get(id))
          .filter((n): n is NoteMetadata => n !== undefined && n.deleted_at === null);
        setFound(s === null ? tabs : tabs.filter((n) => isUnderPath(n.path, s)));
        setIncomplete(false);
        return;
      }
      let current = true;
      const timer = setTimeout(() => {
        transport.notes
          .search(q)
          .then((result) => {
            if (!current) return;
            const live = result.notes.filter((n) => n.deleted_at === null);
            setFound(s === null ? live : live.filter((n) => isUnderPath(n.path, s)));
            setIncomplete(!result.complete);
          })
          .catch(() => {
            if (!current) return;
            setFound([]);
            setIncomplete(true);
          });
      }, 150);
      onCleanup(() => {
        current = false;
        clearTimeout(timer);
      });
    }),
  );

  // A scoped search is for notes only. With nothing typed, every command.
  const shownCommands = createMemo(() => {
    if (scope() !== null) return [];
    const q = query();
    if (!q.trim()) return commands();
    return rank(
      commands().filter((c) => matchScore(c.label, q) > 0),
      (c) => c.label,
      q,
    );
  });
  // The search finds notes by more than their name; ones whose name matches
  // come first.
  const shownNotes = createMemo(() => rank(found(), noteDisplayName, query()).slice(0, MAX_NOTES));
  // Notes lead when one answers the query better than any command, so Enter
  // on a note's exact name opens the note rather than a command that only
  // mentions the word.
  const notesFirst = createMemo(() => {
    const q = query();
    const best = <T,>(items: ReadonlyArray<T>, name: (item: T) => string) =>
      Math.max(0, ...items.map((item) => matchScore(name(item), q)));
    return best(shownNotes(), noteDisplayName) > best(shownCommands(), (c) => c.label);
  });
  const commandOptions = createMemo<ReadonlyArray<Option>>(() =>
    shownCommands().map((command) => ({ kind: "command" as const, command })),
  );
  const noteOptions = createMemo<ReadonlyArray<Option>>(() =>
    shownNotes().map((note) => ({ kind: "note" as const, note })),
  );
  const options = createMemo<ReadonlyArray<Option>>(() =>
    notesFirst()
      ? [...noteOptions(), ...commandOptions()]
      : [...commandOptions(), ...noteOptions()],
  );
  const nav = createListNav(() => options().length);
  const active = nav.active;
  createEffect(on([query, scope], () => nav.reset()));

  function choose(option: Option | undefined) {
    if (!option) return;
    if (option.kind === "command") runAndClose(option.command.run);
    else runAndClose(() => navigate(noteHref(option.note.note_id)));
  }

  function onKeyDown(e: KeyboardEvent) {
    if (nav.key(e)) return;
    switch (e.key) {
      case "Enter":
        e.preventDefault();
        choose(options()[active()]);
        break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        close();
        break;
      case "Tab":
        // The field is the only stop in the dialog.
        e.preventDefault();
        break;
      case "Backspace":
        if (!query() && scope() !== null) setScope(null);
        break;
    }
  }

  // Keep the highlighted option in view as it moves.
  createEffect(() => {
    document.getElementById(`palette-option-${active()}`)?.scrollIntoView?.({ block: "nearest" });
  });

  onMount(() => input?.focus());
  // Fetch what a search reads while the person is still typing.
  onMount(() => transport.notes.prepareSearch());

  const optionId = (i: number) => `palette-option-${i}`;
  const indexOf = (option: Option) => options().indexOf(option);

  const Row = (p: { option: Option; children: JSX.Element }) => {
    const i = () => indexOf(p.option);
    return (
      // The field keeps focus and points at the option (aria-activedescendant);
      // the mouse can still pick one.
      // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard selection goes through the field.
      <div
        id={optionId(i())}
        role="option"
        tabIndex={-1}
        aria-selected={i() === active()}
        class="palette-option"
        onMouseMove={() => nav.pick(i())}
        onClick={() => choose(p.option)}
      >
        {p.children}
      </div>
    );
  };

  const commandGroup = () => (
    <Show when={shownCommands().length > 0}>
      {/* biome-ignore lint/a11y/useSemanticElements: a group of options inside a listbox, as the ARIA listbox pattern has it; a fieldset is for form controls. */}
      <div role="group" aria-labelledby="palette-commands">
        <div id="palette-commands" class="palette__group" role="presentation">
          Commands
        </div>
        <For each={commandOptions()}>
          {(option) => {
            const c = (option as Extract<Option, { kind: "command" }>).command;
            return (
              <Row option={option}>
                <span class={`${c.icon} icon-md`} aria-hidden="true" />
                <span class="truncate">{c.label}</span>
                <Show when={c.chip}>
                  <span class="topbar-chip palette__chip">{c.chip}</span>
                </Show>
                <Show when={c.keys}>
                  {(k) => <kbd class="palette__kbd">{displayCombo(k())}</kbd>}
                </Show>
              </Row>
            );
          }}
        </For>
      </div>
    </Show>
  );

  const noteGroup = () => (
    <Show when={noteOptions().length > 0}>
      {/* biome-ignore lint/a11y/useSemanticElements: a group of options inside a listbox, as the ARIA listbox pattern has it; a fieldset is for form controls. */}
      <div role="group" aria-labelledby="palette-notes">
        <div id="palette-notes" class="palette__group" role="presentation">
          {query().trim() ? "Notes" : "Open notes"}
        </div>
        <For each={noteOptions()}>
          {(option) => {
            const n = (option as Extract<Option, { kind: "note" }>).note;
            return (
              <Row option={option}>
                <span class="i-iconoir-page icon-md" aria-hidden="true" />
                <span class="truncate">{noteDisplayName(n)}</span>
                <Show when={folderOf(n.path)}>
                  {(f) => <span class="palette__where">{f()}/</span>}
                </Show>
              </Row>
            );
          }}
        </For>
      </div>
    </Show>
  );

  return (
    <div class="palette-layer">
      <button
        type="button"
        class="palette-scrim"
        tabIndex={-1}
        aria-hidden="true"
        onClick={close}
      />
      <div
        class="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        data-testid="command-palette"
      >
        <div class="palette__field">
          <span class="palette__prompt" aria-hidden="true">
            ›
          </span>
          <Show when={scope()}>
            {(s) => (
              <span class="topbar-chip">
                in {s()}
                <button
                  type="button"
                  class="palette__chip-x"
                  tabIndex={-1}
                  aria-label="Search the whole vault"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setScope(null)}
                >
                  <span class="i-iconoir-xmark icon-xs" aria-hidden="true" />
                </button>
              </span>
            )}
          </Show>
          <input
            ref={input}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-autocomplete="list"
            aria-activedescendant={options().length ? optionId(active()) : undefined}
            aria-label={scope() ? `Search notes in ${scope()}` : "Search notes or run a command"}
            placeholder={scope() ? "Search notes in this folder" : "Type a note name or an action"}
            spellcheck={false}
            autocomplete="off"
            value={query()}
            onInput={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={onKeyDown}
          />
          <kbd class="palette__esc">Esc</kbd>
        </div>

        <div id="palette-list" role="listbox" aria-label="Results" class="palette__list">
          <Show when={notesFirst()} fallback={[commandGroup(), noteGroup()]}>
            {[noteGroup(), commandGroup()]}
          </Show>
          <Show when={options().length === 0 && !incomplete()}>
            <p class="palette__empty">{query().trim() ? "Nothing matches." : "No open notes."}</p>
          </Show>
          <Show when={incomplete()}>
            <p class="palette__empty" role="status">
              Some notes could not be searched just now. Try again in a moment.
            </p>
          </Show>
        </div>

        <div class="palette__foot" aria-hidden="true">
          <span>Up, Down to move</span>
          <span>Enter to run</span>
          <span class="ml-auto">Type a note name or an action</span>
        </div>
      </div>
    </div>
  );
}
