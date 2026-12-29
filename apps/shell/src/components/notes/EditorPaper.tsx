import { createEffect, type JSX, on, Show } from "solid-js";
import type { createEditor, EditorHandle } from "@/lib/editor/view";
import { DocumentScroll } from "./DocumentScroll";
import { DocumentSurface } from "./DocumentSurface";
import { EditorHeader } from "./EditorHeader";
import { createLinkSuggest, editorSuggest, type LinkSuggest } from "./LinkSuggest";
import { editorEmbeds, editorLinks, type NoteLinks } from "./note-links";
import { PaperSheet } from "./PaperSheet";

/** What `createEditor` takes for links, suggestions and embeds. */
type LinkedOptions = Pick<Parameters<typeof createEditor>[0], "links" | "suggest" | "embeds">;

export type LinkedEditor = {
  /** Notes to link to, listed under the caret as a link is typed. */
  readonly suggest: LinkSuggest | undefined;
  /** The options to create the editor with, from the links as they are. */
  readonly options: () => LinkedOptions;
};

/**
 * The link, suggestion and embed wiring an editor of a note's text shares:
 * the options to create it with, and marking its links and drawing its
 * embeds again as the notes change. `links` is read at each use, so it
 * follows the props it comes from; `editor` is the editor once made.
 */
export function createLinkedEditorOptions(
  links: () => NoteLinks | undefined,
  editor: () => EditorHandle | undefined,
): LinkedEditor {
  const suggestSource = links()?.suggest;
  const suggest = suggestSource ? createLinkSuggest(suggestSource) : undefined;

  // The notes changed, so what each link names may have: mark them again.
  createEffect(
    on(
      () => links()?.resolves(),
      () => editor()?.refreshLinks(),
      { defer: true },
    ),
  );

  // The notes changed, or text an embed waits for landed: draw again the
  // embeds that show something else now.
  createEffect(
    on(
      () => links()?.embeds.changed(),
      () => editor()?.refreshEmbeds(),
      { defer: true },
    ),
  );

  return {
    suggest,
    options: () => {
      const wikilinks = editorLinks(links);
      const suggestHandlers = suggest ? editorSuggest(suggest) : undefined;
      const embeds = editorEmbeds(links);
      return {
        ...(wikilinks ? { links: wikilinks } : {}),
        ...(suggestHandlers ? { suggest: suggestHandlers } : {}),
        ...(embeds ? { embeds } : {}),
      };
    },
  };
}

type EditorPaperProps = {
  /** The formatting toolbar, pinned over the page. */
  readonly toolbar: JSX.Element;
  /** Controls placed over the text, such as a table's menu. */
  readonly overText?: JSX.Element;
  /** At the far end of the toolbar's band. */
  readonly headerEnd?: JSX.Element;
  /** The text as markdown, shown read-only in the editor's place while set.
   *  The editor stays mounted underneath, so nothing typed is lost. */
  readonly markdown?: string | null;
  readonly linked: LinkedEditor;
  /** Between the toolbar and the page, outside its scroll. */
  readonly status?: JSX.Element;
  /** A click anywhere in the scrolling region. */
  readonly onClick?: (event: MouseEvent & { currentTarget: HTMLDivElement }) => void;
  /** Receives the element the editor is made in. */
  readonly surfaceRef: (el: HTMLDivElement) => void;
  readonly surfaceTestId: string;
  /** On the paper above the text. */
  readonly children?: JSX.Element;
};

/** The page an editor of a note's text sits on: its toolbar, the link
 *  suggestions, and the paper sheet with the text on it. */
export function EditorPaper(props: EditorPaperProps) {
  const suggest = props.linked.suggest;
  return (
    <div class="flex flex-col h-full min-h-0">
      <EditorHeader toolbar={props.toolbar} end={props.headerEnd} />
      {suggest && <suggest.List />}
      {props.status}
      <DocumentScroll onClick={props.onClick}>
        <PaperSheet>
          {props.children}
          <DocumentSurface>
            <Show when={props.markdown != null}>
              <section aria-label="Markdown">
                <pre class="m-0 font-mono text-[13px] leading-[1.7] text-fg whitespace-pre-wrap break-words">
                  {props.markdown}
                </pre>
              </section>
            </Show>
            <div class="relative" classList={{ hidden: props.markdown != null }}>
              <div
                ref={props.surfaceRef}
                class="superstow-editor min-h-[16rem]"
                data-testid={props.surfaceTestId}
              />
              {props.overText}
            </div>
          </DocumentSurface>
        </PaperSheet>
      </DocumentScroll>
    </div>
  );
}
