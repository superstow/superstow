import { createSignal, type JSX, onCleanup, onMount, Show } from "solid-js";
import { DocumentScroll } from "@/components/notes/DocumentScroll";
import { DocumentSurface } from "@/components/notes/DocumentSurface";
import { EditorHeader } from "@/components/notes/EditorHeader";
import { EditorToolbar } from "@/components/notes/EditorToolbar";
import { PaperSheet } from "@/components/notes/PaperSheet";
import { docToMarkdown, markdownToDoc } from "@/lib/editor/serialise";
import { createEditor, type EditorHandle, type EditorStateSnapshot } from "@/lib/editor/view";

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
};

/**
 * The editor surface for review mode. The same ProseMirror stack, toolbar,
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
  const [editorState, setEditorState] = createSignal<EditorStateSnapshot | null>(null);
  const [handle, setHandle] = createSignal<EditorHandle | null>(null);

  onMount(() => {
    if (!containerRef) return;
    editor = createEditor({
      container: containerRef,
      initialDoc: markdownToDoc(props.initialBody),
      onChange: (doc) => props.onChange(docToMarkdown(doc)),
      // Mod-S has nothing to flush to (autosave handles persistence); just
      // swallow the browser's save dialog.
      onSaveShortcut: () => true,
      onStateChange: setEditorState,
    });
    setHandle(editor);
  });

  onCleanup(() => {
    editor?.destroy();
    setHandle(null);
  });

  return (
    <div class="flex flex-col h-full min-h-0">
      <EditorHeader toolbar={<EditorToolbar state={editorState} commands={handle} />} />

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
              class="remstow-editor min-h-[16rem]"
              data-testid="review-editor-surface"
            />
          </DocumentSurface>
        </PaperSheet>
      </DocumentScroll>
    </div>
  );
}
