import { type JSX, onCleanup, onMount, Show } from "solid-js";
import { createLinkedEditorOptions, EditorPaper } from "@/components/notes/EditorPaper";
import { createToolbarBinding } from "@/components/notes/EditorToolbar";
import type { NoteLinks } from "@/components/notes/note-links";
import { isMarkerLine } from "@/lib/diff/merge3";
import { markedLinesPlugin } from "@/lib/editor/marked-lines";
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
 * to the notes PATCH endpoint and its snapshots.
 */
export function ReviewEditor(props: Props) {
  let containerRef: HTMLDivElement | undefined;
  let editor: EditorHandle | undefined;
  const toolbar = createToolbarBinding();
  const linked = createLinkedEditorOptions(
    () => props.links,
    () => editor,
  );

  onMount(() => {
    if (!containerRef) return;
    // Blocks the reviewer did not touch are written back as they were; the
    // map moves to each text written, as a note's own saves do.
    const loaded = loadMarkdown(props.initialBody);
    let sourceMap = loaded.map;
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
      // A merge's marker lines stand out, with no bold to type into.
      plugins: [markedLinesPlugin(isMarkerLine)],
      ...linked.options(),
    });
    toolbar.attach(editor);
  });

  onCleanup(() => {
    editor?.destroy();
    toolbar.attach(null);
  });

  return (
    <EditorPaper
      toolbar={toolbar.toolbar()}
      overText={toolbar.tableMenu()}
      linked={linked}
      surfaceRef={(el) => {
        containerRef = el;
      }}
      surfaceTestId="review-editor-surface"
    >
      <Show when={props.title}>
        <div class="mb-2">{props.title}</div>
      </Show>
      <Show when={props.meta}>
        <p class="font-mono text-[11px] text-fg-tertiary tracking-[0.02em] flex gap-[14px] mb-9">
          {props.meta}
        </p>
      </Show>
    </EditorPaper>
  );
}
