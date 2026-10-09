import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { isSystemNoteType } from "@/lib/api/types";
import { type ExportNote, zipExport } from "@/lib/notes/markdown-export";
import { createNotesStore } from "@/lib/notes/store";
import { transport } from "@/lib/transport";

/**
 * Settings → Export. Builds a markdown-per-note zip (YAML frontmatter + body)
 * with an id/path manifest, entirely client-side: bodies are fetched as
 * ciphertext and decrypted here, so the server never sees plaintext. The export
 * round-trips back into remstow (or any markdown editor) — your notes are yours.
 */
export function ExportCard() {
  const store = createNotesStore();
  const [busy, setBusy] = createSignal(false);
  const [result, setResult] = createSignal<string | null>(null);

  async function exportAll() {
    // Guard and per-note reads both consult the transport, so the check can't
    // disagree with what readBody sees (they'd read different holders otherwise).
    if (!transport.isUnlocked()) {
      setResult("Your notes are locked. Unlock them first, then export.");
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      // Content notes only — the composer/note-type system notes aren't user prose.
      const metas = store.liveNotes().filter((n) => !isSystemNoteType(n.type));
      const notes: ExportNote[] = [];
      let failed = 0;
      for (const meta of metas) {
        try {
          const { body } = await transport.notes.readBody(meta.note_id);
          notes.push({
            id: meta.note_id,
            path: meta.path ?? `untitled/${meta.note_id}`,
            type: meta.type,
            frontmatter: meta.frontmatter,
            body,
          });
        } catch {
          failed++;
        }
      }
      downloadZip(zipExport(notes));
      setResult(
        `Exported ${notes.length} note${notes.length === 1 ? "" : "s"}${
          failed > 0 ? `, ${failed} couldn't be read` : ""
        }.`,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Export</span>}>
      <p class="font-sans text-caption text-fg-tertiary mb-5 max-w-prose">
        Download every note as a markdown file with its YAML frontmatter, zipped with an{" "}
        <span class="text-fg-secondary">id and path manifest</span>. Built entirely on your device:
        notes are decrypted here, never on the server. The export re-opens in any markdown editor
        and re-imports here without duplicating notes.
      </p>
      <Button variant="secondary" size="sm" disabled={busy()} onClick={() => void exportAll()}>
        {busy() ? "Preparing…" : "Download my notes"}
      </Button>
      <Show when={result()}>
        {(msg) => (
          <p role="status" class="font-sans text-caption text-fg-secondary pt-3">
            {msg()}
          </p>
        )}
      </Show>
    </Card>
  );
}

/** Trigger a browser download of the zip archive. */
function downloadZip(zip: Uint8Array): void {
  const blob = new Blob([zip as BlobPart], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "remstow-export.zip";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
