import { createSignal, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import { createToastStack, ToastStack } from "@/components/primitives/Toast";
import type { Frontmatter } from "@/lib/api/types";
import { buildExportFilename, buildExportMarkdown } from "@/lib/editor/composer-export-file";
import { estimateTokens } from "@/lib/editor/token-estimate";

type Props = {
  /** Assembles the prompt with ref content inlined at the active wrapper format. */
  buildPrompt: () => string;
  /** Assembles the reference-only form (breadcrumbs, no inlined content). */
  buildReferenceOnly: () => string;
  /** Composer display name — seeds the export filename. */
  composerName: string;
  /** Composer frontmatter — embedded in the exported .md's YAML block. */
  frontmatter: Frontmatter;
  /** Whether there's anything to copy/export (gates the buttons). */
  canCopy: boolean;
  /**
   * Hide the primary Copy button — the v6.1 composer surfaces the primary
   * Copy in the toolbar (via the registered `copy` command), leaving this
   * row for the secondary Preview / Copy-without-content / Export actions.
   */
  hidePrimaryCopy?: boolean;
  /** Test seam for the export timestamp + filename clock. */
  now?: () => Date;
  /** Exposes the copy/preview handlers so the editor keymap can fire them. */
  registerCommands?: (commands: {
    copy: () => void;
    copyWithoutContent: () => void;
    preview: () => void;
  }) => void;
};

/**
 * The composer's terminus: assemble the prompt and get it out. Per the
 * composing spec's action row — Preview (verify before copy), Copy
 * (content inlined), Copy without content (reference-only breadcrumbs),
 * and Export .md (download with frontmatter). Copy/Export confirm via a
 * toast carrying the token estimate; no network call is ever made.
 */
export function ComposerActionRow(props: Props) {
  const toasts = createToastStack();
  const [previewOpen, setPreviewOpen] = createSignal(false);
  const [previewText, setPreviewText] = createSignal("");

  async function writeClipboard(text: string, label: string): Promise<void> {
    if (text.length === 0) return;
    try {
      // Synchronous within the click gesture so the clipboard write keeps
      // the user-activation; no awaited work before this call.
      await navigator.clipboard.writeText(text);
      toasts.push({
        message: `${label} · ~${estimateTokens(text).toLocaleString()} tokens`,
        durationMs: 2500,
      });
    } catch {
      toasts.push({
        message: "Clipboard access denied — check browser permissions.",
        tone: "danger",
        durationMs: 4000,
      });
    }
  }

  function onCopy() {
    void writeClipboard(props.buildPrompt(), "Copied");
  }

  function onCopyWithoutContent() {
    void writeClipboard(props.buildReferenceOnly(), "Copied (references only)");
  }

  function onPreview() {
    setPreviewText(props.buildPrompt());
    setPreviewOpen(true);
  }

  function onExport() {
    const prompt = props.buildPrompt();
    if (prompt.length === 0) return;
    const now = (props.now ?? (() => new Date()))();
    const file = buildExportMarkdown(prompt, props.frontmatter, now.toISOString());
    const filename = buildExportFilename(props.composerName, now);
    triggerDownload(filename, file);
    toasts.push({ message: `Exported ${filename}`, durationMs: 2500 });
  }

  // The editor's keymap dispatches the action-row chords (⌘⏎ / ⌘⇧⏎ / ⌘P)
  // through these same handlers, so a shortcut and a button-click are the
  // identical path. A keymap-fired copy still no-ops on an empty doc
  // because buildPrompt() returns "" and writeClipboard guards on length.
  onMount(() => {
    props.registerCommands?.({
      copy: onCopy,
      copyWithoutContent: onCopyWithoutContent,
      preview: onPreview,
    });
  });

  return (
    <div
      class="flex items-center flex-wrap gap-2 pt-3 border-t border-hairline-2"
      data-testid="composer-action-row"
    >
      <Button
        variant="secondary"
        size="sm"
        disabled={!props.canCopy}
        onClick={onPreview}
        data-testid="composer-preview-button"
      >
        <span class="i-lucide-eye icon-sm" aria-hidden="true" />
        Preview
      </Button>
      <Show when={!props.hidePrimaryCopy}>
        <Button
          variant="primary"
          size="sm"
          disabled={!props.canCopy}
          onClick={onCopy}
          data-testid="composer-copy-button"
        >
          <span class="i-lucide-clipboard-copy icon-sm" aria-hidden="true" />
          Copy
        </Button>
      </Show>
      <Button
        variant="ghost"
        size="sm"
        disabled={!props.canCopy}
        onClick={onCopyWithoutContent}
        data-testid="composer-copy-refs-only-button"
      >
        Copy without content
      </Button>
      <Button
        variant="ghost"
        size="sm"
        disabled={!props.canCopy}
        onClick={onExport}
        data-testid="composer-export-button"
      >
        <span class="i-lucide-download icon-sm" aria-hidden="true" />
        Export .md
      </Button>

      <Modal
        open={previewOpen()}
        onClose={() => setPreviewOpen(false)}
        labelledBy="composer-preview-title"
      >
        <ModalHeader id="composer-preview-title">Prompt preview</ModalHeader>
        <ModalBody>
          <p class="text-caption text-fg-tertiary">
            Exactly what lands on the clipboard at the current wrapper format.
          </p>
          <section
            tabindex="0"
            aria-label="Prompt preview"
            class="bg-page border border-hairline-2 rounded-sm p-3 max-h-[50vh] overflow-auto focus-ring"
            data-testid="composer-preview-text"
          >
            <pre class="font-mono text-caption text-fg whitespace-pre-wrap">{previewText()}</pre>
          </section>
        </ModalBody>
        <ModalFooter>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setPreviewOpen(false)}
            data-testid="composer-preview-close"
          >
            Close
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => void writeClipboard(previewText(), "Copied")}
            data-testid="composer-preview-copy"
          >
            Copy
          </Button>
        </ModalFooter>
      </Modal>

      <ToastStack toasts={toasts.toasts()} onDismiss={toasts.dismiss} />
    </div>
  );
}

/**
 * Triggers a client-side download of `content` as `filename`. Uses a
 * Blob object URL (revoked after the click) so large prompts don't bloat
 * a data: URL. No network is involved.
 */
function triggerDownload(filename: string, content: string): void {
  if (typeof document === "undefined") return;
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
