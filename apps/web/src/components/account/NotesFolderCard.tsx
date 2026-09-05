import { createResource, createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
import { refetchNotes } from "@/lib/notes/store";
import { transport } from "@/lib/transport";
import type { ReindexReport } from "@/lib/transport/types";

/**
 * Settings → the folder your notes live in.
 *
 * The card that makes the promise checkable. Everything else in the app says
 * the notes are yours; this one tells you where they are, so you can open the
 * folder and see markdown files with your own names on them.
 */
export function NotesFolderCard() {
  const [root, { refetch }] = createResource(() => transport.vaultLocation.root());
  const [draft, setDraft] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [status, setStatus] = createSignal<string | null>(null);
  const [scan, setScan] = createSignal<ReindexReport | null>(null);

  async function choose() {
    const path = draft().trim();
    if (!path) return;
    setBusy(true);
    setStatus(null);
    try {
      await transport.vaultLocation.setRoot(path);
      setStatus(`Saved. mondview will use ${path} the next time it starts.`);
      setDraft("");
      void refetch();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function rescan() {
    setBusy(true);
    setStatus(null);
    try {
      const report = await transport.vaultLocation.reindex();
      setScan(report);
      refetchNotes();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <div class="flex flex-col gap-4">
        <div>
          <p class="font-serif text-[20px] mb-1">Where your notes live</p>
          <p class="font-sans text-caption text-fg-secondary">
            Every note is a markdown file in this folder, with its frontmatter and its own name.
            Open it in any editor. mondview only writes files you asked it to write, and never
            deletes one — removed notes move to a trash folder inside it.
          </p>
        </div>

        <Show when={root()}>
          {(current) => (
            <div class="flex flex-col gap-1">
              <span class="eyebrow-label">Folder</span>
              <span class="font-mono text-[12.5px] break-all" data-testid="notes-root">
                {current().path}
              </span>
              <Show when={!current().chosen}>
                <span class="font-sans text-[12.5px] text-fg-tertiary">
                  This is the default. Point mondview at a folder you already keep notes in and they
                  become your vault, with no import step.
                </span>
              </Show>
            </div>
          )}
        </Show>

        <div class="flex items-end gap-2">
          <div class="flex-1 flex flex-col gap-1">
            <label class="eyebrow-label" for="notes-folder-path">
              Use a different folder
            </label>
            <Input
              id="notes-folder-path"
              mono
              placeholder="/path/to/your/notes"
              value={draft()}
              onInput={(e) => setDraft(e.currentTarget.value)}
            />
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy() || !draft().trim()}
            onClick={choose}
          >
            Use this folder
          </Button>
        </div>

        {/* Said plainly rather than discovered: swapping the folder under a
            running window would leave open notes, search and the explorer all
            referring to a vault that is no longer on screen. */}
        <p class="font-sans text-[12.5px] text-fg-tertiary">
          A new folder takes effect when mondview next starts.
        </p>

        <div class="flex items-center gap-3">
          <Button variant="secondary" size="sm" disabled={busy()} onClick={rescan}>
            Rescan folder
          </Button>
          <Show when={scan()}>
            {(report) => (
              <span class="font-mono text-[11px] text-fg-tertiary" data-testid="rescan-report">
                {report().added} new, {report().changed} changed, {report().moved} moved,{" "}
                {report().removed} gone
                <Show when={report().skipped > 0}>, {report().skipped} skipped</Show>
              </span>
            )}
          </Show>
        </div>

        <Show when={scan()?.removalsWithheld}>
          <p class="font-sans text-[12.5px] text-warning" data-testid="removals-withheld">
            Notes are missing from the folder, but too many at once to be sure you deleted them.
            Nothing was removed. Check the folder is the right one and fully available, then rescan.
          </p>
        </Show>

        <Show when={status()}>
          {(message) => (
            <p class="font-sans text-[12.5px] text-fg-secondary" data-testid="notes-root-status">
              {message()}
            </p>
          )}
        </Show>
      </div>
    </Card>
  );
}
