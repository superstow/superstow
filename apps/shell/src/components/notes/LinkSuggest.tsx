import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { Portal } from "solid-js/web";
import type { NoteMetadata } from "@/lib/api/types";
import { insertLink, type LinkSuggestHandlers, noteHeadings } from "@/lib/editor/link-suggest";
import { type OpenLink, suggestHeadings, suggestNotes } from "@/lib/notes/link-suggest";
import { linkIndex, resolveLink } from "@/lib/notes/links";
import { transport } from "@/lib/transport";
import type { Anchor } from "@/lib/ui/caret-rect";
import { placeList, visibleArea } from "@/lib/ui/place-list";

/** The notes a link can be made to, and where the note it is written in
 *  sits (null: unfiled), so a choice inserts the target that resolves. */
export type LinkSuggestSource = {
  readonly notes: Accessor<ReadonlyArray<NoteMetadata>>;
  readonly path: Accessor<string | null>;
};

/** A link being typed in some field, and how to put a choice into it. */
export type SuggestTarget = {
  readonly link: OpenLink;
  /** Where its `[[` is: a link with the same key is the same link. */
  readonly key: number;
  /** The field being typed in, which keeps focus and points at the option. */
  readonly field: HTMLElement;
  /** Where its `[[` is on screen, measured when the list is placed. */
  readonly anchor: () => Anchor | null;
  /** Put the link `inner` in place of what was typed, read from the field as
   *  it is then. */
  readonly insert: (inner: string) => void;
};

type Option = {
  readonly icon: string;
  readonly label: string;
  /** Beside it, quieter: the folder of a shared name, or the note an alias
   *  is of. */
  readonly detail: string | null;
  readonly inner: string;
};

/** A heading list, for the note it was read from. */
type Headings = { readonly noteId: string; readonly list: ReadonlyArray<string> };

const sameTarget = (a: SuggestTarget | null, b: SuggestTarget | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.key === b.key &&
    a.field === b.field &&
    JSON.stringify(a.link) === JSON.stringify(b.link));

/** The note an option is for, said for one whose name others share. */
function whereLabel(folder: string | null): string | null {
  if (folder === null) return null;
  return folder === "" ? "top level" : `${folder}/`;
}

/**
 * Suggestions for a link being typed, as a list under the caret: notes
 * (and aliases) after `[[`, that note's headings after its name and `#`.
 * Whatever field the link is typed in reports it (`show`) and gives the list
 * its keys (`keydown`): Up and Down move, Enter inserts, Escape closes it
 * until another link is started. A combobox in the command palette's way:
 * focus stays in the field, which points at the highlighted option.
 *
 * Headings are read when `#` follows a name that resolves: the note's text
 * from what this session already holds (the bodies search reads), or that
 * one note fetched when it holds none yet.
 */
export function createLinkSuggest(source: LinkSuggestSource) {
  const listId = `link-suggest-${createUniqueId()}`;
  const optionId = (i: number) => `${listId}-${i}`;
  const [target, setTarget] = createSignal<SuggestTarget | null>(null, { equals: sameTarget });
  const [dismissed, setDismissed] = createSignal<number | null>(null);
  const [picked, setPicked] = createSignal(0);
  const [headings, setHeadings] = createSignal<Headings | null>(null);

  /** The note the heading stage names, when it names one. */
  const headingNote = createMemo(() => {
    const link = target()?.link;
    if (link?.kind !== "heading") return null;
    return resolveLink(link.target, source.path(), linkIndex(source.notes()))?.note_id ?? null;
  });

  // Read the named note's headings each time a link names it: the note may
  // have changed since. A list already read shows until the new one lands.
  createEffect(
    on(headingNote, (noteId) => {
      if (noteId === null) return;
      let current = true;
      onCleanup(() => {
        current = false;
      });
      transport.notes
        .textsForLinks([noteId])
        .then(({ bodies }) => {
          const body = bodies.get(noteId);
          if (current) setHeadings({ noteId, list: body ? noteHeadings(body) : [] });
        })
        .catch(() => {
          if (current) setHeadings({ noteId, list: [] });
        });
    }),
  );

  const options = createMemo<ReadonlyArray<Option>>(() => {
    const link = target()?.link;
    if (!link) return [];
    if (link.kind === "heading") {
      const noteId = headingNote();
      const known = headings();
      if (noteId === null || known?.noteId !== noteId) return [];
      return suggestHeadings(link.query, link.target, known.list).map((h) => ({
        icon: "i-iconoir-hashtag",
        label: h.heading,
        detail: null,
        inner: h.inner,
      }));
    }
    return suggestNotes(link.query, source.notes(), source.path()).map((s) => {
      const where = whereLabel(s.folder);
      return {
        icon: "i-iconoir-page",
        label: s.alias ?? s.name,
        detail: s.alias === null ? where : `${s.folder ? `${s.folder}/` : ""}${s.name}`,
        inner: s.inner,
      };
    });
  });

  const open = createMemo(() => {
    const t = target();
    return t !== null && dismissed() !== t.key && options().length > 0;
  });

  /** The highlighted row: the one picked, or the last when the list has
   *  since got shorter (a sync, or a fresh heading list), so the field never
   *  points at a row that is gone. */
  const active = createMemo(() => Math.max(0, Math.min(picked(), options().length - 1)));

  // A new link, or more typed: back to the best match.
  createEffect(on(target, () => setPicked(0)));

  /** Report the link being typed, or null when there is none. */
  function show(next: SuggestTarget | null) {
    if (next === null || next.key !== target()?.key) setDismissed(null);
    setTarget(next);
  }

  function choose(option: Option | undefined) {
    const t = target();
    if (!t || !option) return;
    t.insert(option.inner);
  }

  /** A key in the field: true when the list took it. */
  function keydown(e: KeyboardEvent): boolean {
    if (!open() || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return false;
    const n = options().length;
    switch (e.key) {
      case "ArrowDown":
        setPicked((active() + 1) % n);
        break;
      case "ArrowUp":
        setPicked((active() - 1 + n) % n);
        break;
      case "Enter":
        if (e.shiftKey) return false;
        choose(options()[active()]);
        break;
      case "Escape":
        setDismissed(target()?.key ?? null);
        // The list, not the drawer or page around it, is what Escape closes.
        e.stopPropagation();
        break;
      default:
        return false;
    }
    e.preventDefault();
    return true;
  }

  // The field says which option is highlighted while the list is open.
  createEffect(() => {
    const field = target()?.field;
    if (!field || !open()) return;
    field.setAttribute("aria-autocomplete", "list");
    field.setAttribute("aria-controls", listId);
    field.setAttribute("aria-activedescendant", optionId(active()));
    onCleanup(() => {
      field.removeAttribute("aria-autocomplete");
      field.removeAttribute("aria-controls");
      field.removeAttribute("aria-activedescendant");
    });
  });

  // Keep the highlighted option in view as it moves.
  createEffect(() => {
    if (!open()) return;
    document.getElementById(optionId(active()))?.scrollIntoView?.({ block: "nearest" });
  });

  /** Where the list goes: under the `[[`, or over it when there is more room
   *  there, inside the gutters of what can be seen (see `placeList`). */
  const [place, setPlace] = createSignal<JSX.CSSProperties>({});
  function measure() {
    const t = target();
    if (!t) return;
    const box = t.field.getBoundingClientRect();
    const at = t.anchor() ?? { left: box.left, top: box.top, bottom: box.bottom };
    setPlace(placeList(at, visibleArea()));
  }
  createEffect(() => {
    if (!open()) return;
    target();
    measure();
    // Scrolling and resizing fire many times a frame, and measuring a text
    // area's caret lays out a copy of it: measure once a frame at most, and
    // not for the list scrolling itself.
    let frame = 0;
    const again = (e: Event) => {
      if (frame !== 0) return;
      const list = document.getElementById(listId);
      if (list && e.target instanceof Node && list.contains(e.target)) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    window.addEventListener("scroll", again, true);
    window.addEventListener("resize", again);
    window.visualViewport?.addEventListener("resize", again);
    window.visualViewport?.addEventListener("scroll", again);
    onCleanup(() => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", again, true);
      window.removeEventListener("resize", again);
      window.visualViewport?.removeEventListener("resize", again);
      window.visualViewport?.removeEventListener("scroll", again);
    });
  });

  /** The list, drawn over the page while it is open. */
  function List() {
    return (
      <Show when={open()}>
        <Portal>
          <div
            id={listId}
            role="listbox"
            aria-label={target()?.link.kind === "heading" ? "Headings to link to" : "Notes to link"}
            class="link-suggest fixed z-context-menu overflow-y-auto rounded-md border border-hairline-1 bg-surface-raised shadow-popover py-1"
            style={place()}
            data-testid="link-suggest"
          >
            <For each={options()}>
              {(option, i) => (
                // The field keeps focus and points at the option; a click or a
                // tap still picks one, without taking focus from the field.
                // biome-ignore lint/a11y/useKeyWithClickEvents: keyboard selection goes through the field.
                <div
                  id={optionId(i())}
                  role="option"
                  tabIndex={-1}
                  aria-selected={i() === active()}
                  class="palette-option"
                  onPointerDown={(e) => e.preventDefault()}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => setPicked(i())}
                  onClick={() => choose(option)}
                >
                  <span class={`${option.icon} icon-md`} aria-hidden="true" />
                  <span class="link-suggest__name truncate">{option.label}</span>
                  <Show when={option.detail}>
                    {(detail) => <span class="palette__where truncate">{detail()}</span>}
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Portal>
      </Show>
    );
  }

  return { show, keydown, open, List };
}

export type LinkSuggest = ReturnType<typeof createLinkSuggest>;

/** The editor's side: the link being typed in it, and a choice made a link. */
export function editorSuggest(suggest: LinkSuggest): LinkSuggestHandlers {
  return {
    update(at, view) {
      if (!at) {
        suggest.show(null);
        return;
      }
      suggest.show({
        link: at.link,
        key: at.from,
        field: view.dom,
        anchor: () => {
          try {
            return view.coordsAtPos(at.from);
          } catch {
            // Not laid out (a hidden tab): under the editor instead.
            return null;
          }
        },
        insert: (inner) => {
          view.dispatch(insertLink(view.state, at.from, inner));
          view.focus();
        },
      });
    },
    keydown: (event) => suggest.keydown(event),
  };
}
