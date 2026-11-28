import { createEffect, type JSX, on, onCleanup, onMount, Show } from "solid-js";
import { DocumentScroll } from "@/components/notes/DocumentScroll";
import { DocumentSurface } from "@/components/notes/DocumentSurface";
import { EditorHeader } from "@/components/notes/EditorHeader";
import { createToolbarBinding } from "@/components/notes/EditorToolbar";
import { createLinkSuggest, editorSuggest } from "@/components/notes/LinkSuggest";
import { editorEmbeds, editorLinks, type NoteLinks } from "@/components/notes/note-links";
import { PaperSheet } from "@/components/notes/PaperSheet";
import { loadMarkdown, spliceMarkdown } from "@/lib/editor/splice";
import { createEditor, type EditorHandle } from "@/lib/editor/view";

type Props = {
  /** Initial markdown to seed the editor — the working copy if one exists,
   *  otherwise the decrypted proposal body. */
  initialBody: string;
  /** Fires with the serialised markdown on every doc change. The panel owns
   *  persistence (debounced write to the draft store). */
  onChange: (markdown: string) => void;
  /** Title line rendered at the top of the paper. */
  title?: JSX.Element;
  /** Mono meta line under the title — `type · status · date`. */
  meta?: JSX.Element;
  /** Opens and marks the links in the text, as in a note. */
  links?: NoteLinks;
};

/**
 * The editor surface for review mode. The same ProseMirror stack, toolbar
 * and paper sheet the drafting surface uses, but with no vault save: changes
 * are emitted to the caller as markdown, which persists them to the
 * client-side working copy. Nothing here writes to the server — only Accept
 * (in the panel) materialises the edited body into the vault.
 *
 * This deliberately does not reuse `NoteEditor`, whose save pipeline is bound
 * to the notes PATCH endpoint and snapshot/structure machinery.
 */
export function ReviewEditor(props: Props) {
  let containerRef: HTMLDivElement | undefined;
  let editor: EditorHandle | undefined;
  const toolbar = createToolbarBinding();

  // Notes to link to, listed under the caret as a link is typed.
  const suggestSource = props.links?.suggest;
  const suggest = suggestSource ? createLinkSuggest(suggestSource) : undefined;

  onMount(() => {
    if (!containerRef) return;
    // Blocks the reviewer did not touch are written back as they were; the
    // map moves to each text written, as a note's own saves do.
    const loaded = loadMarkdown(props.initialBody);
    let sourceMap = loaded.map;
    const links = editorLinks(() => props.links);
    const suggestHandlers = suggest ? editorSuggest(suggest) : undefined;
    const embeds = editorEmbeds(() => props.links);
    editor = createEditor({
      container: containerRef,
      initialDoc: loaded.doc,
      onChange: (doc) => {
        const spliced = spliceMarkdown(doc, sourceMap);
        sourceMap = spliced.map;
        props.onChange(spliced.markdown);
      },
      onStateChange: toolbar.onStateChange,
      // Mod-S has nothing to flush to (autosave handles persistence); just
      // swallow the browser's save dialog.
      onSaveShortcut: () => true,
      ...(links ? { links } : {}),
      ...(suggestHandlers ? { suggest: suggestHandlers } : {}),
      ...(embeds ? { embeds } : {}),
    });
    toolbar.attach(editor);
  });

  // The notes changed, so what each link names may have: mark them again.
  createEffect(
    on(
      () => props.links?.resolves(),
      () => editor?.refreshLinks(),
      { defer: true },
    ),
  );

  // The notes changed, or text an embed waits for landed: draw again the
  // embeds that show something else now.
  createEffect(
    on(
      () => props.links?.embeds.changed(),
      () => editor?.refreshEmbeds(),
      { defer: true },
    ),
  );

  onCleanup(() => {
    editor?.destroy();
    toolbar.attach(null);
  });

  return (
    <div class="flex flex-col h-full min-h-0">
      <EditorHeader toolbar={toolbar.toolbar()} />
      {suggest && <suggest.List />}
      <DocumentScroll>
        <PaperSheet>
          <Show when={props.title}>
            <div class="mb-2">{props.title}</div>
          </Show>
          <Show when={props.meta}>
            <p class="font-mono text-[11px] text-fg-tertiary tracking-[0.02em] flex gap-[14px] mb-9">
              {props.meta}
            </p>
          </Show>
          <DocumentSurface>
            <div
              ref={containerRef}
              class="superstow-editor min-h-[16rem]"
              data-testid="review-editor-surface"
            />
          </DocumentSurface>
        </PaperSheet>
      </DocumentScroll>
    </div>
  );
}
