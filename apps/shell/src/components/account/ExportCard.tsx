import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { type ExportNote, type ExportRename, zipExport } from "@/lib/notes/markdown-export";
import { createNotesStore, refetchNotes } from "@/lib/notes/store";
import { transport } from "@/lib/transport";
import { SettingMessage, SettingsCard } from "./SettingsCard";

/**
 * Settings → Export. Builds a markdown-per-note zip (YAML frontmatter + body)
 * with an id/path manifest, entirely client-side: bodies are fetched as
 * ciphertext and decrypted here, so the server never sees plaintext. The export
 * round-trips back into Superstow (or any markdown editor) — your notes are yours.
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
    // The held list stands in for a failed read. Exporting from it would pass off
    // an empty or stale zip as a backup.
    if (store.resource.error) {
      refetchNotes();
      setResult("Couldn't load your notes, so nothing was exported. Try again in a moment.");
      return;
    }
    if (store.resource.latest === undefined) {
      setResult("Your notes are still loading. Try again in a moment.");
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      // Oldest first: where two notes share a path, the older one keeps it.
      const metas = [...store.liveNotes()].sort(
        (a, b) => a.created_at.localeCompare(b.created_at) || a.note_id.localeCompare(b.note_id),
      );
      // Read together, a hundred to a request: one at a time took minutes for a
      // large vault. A note whose body did not come back counts as not read.
      const { bodies } = await transport.notes
        .readBodies(metas.map((meta) => meta.note_id))
        .catch(() => ({ bodies: new Map<string, string>() }));
      const notes: ExportNote[] = [];
      let failed = 0;
      for (const meta of metas) {
        const body = bodies.get(meta.note_id);
        if (body === undefined) {
          failed++;
          continue;
        }
        notes.push({
          id: meta.note_id,
          path: meta.path ?? `untitled/${meta.note_id}`,
          frontmatter: meta.frontmatter,
          body,
        });
      }
      const { zip, renamed } = zipExport(notes);
      downloadZip(zip);
      setResult(
        `Exported ${notes.length} note${notes.length === 1 ? "" : "s"}${
          failed > 0 ? `, ${failed} couldn't be read` : ""
        }.${renamedText(renamed)}`,
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsCard
      title="Export"
      description={
        <>
          Download every note as a markdown file with its YAML frontmatter, zipped with an id and
          path manifest. Built entirely on your device: notes are decrypted here, never on the
          server. The export re-opens in any markdown editor and re-imports here without duplicating
          notes.
        </>
      }
    >
      <div>
        <Button variant="secondary" size="sm" disabled={busy()} onClick={() => void exportAll()}>
          {busy() ? "Preparing…" : "Download my notes"}
        </Button>
      </div>
      <Show when={result()}>{(msg) => <SettingMessage tone="status">{msg()}</SettingMessage>}</Show>
    </SettingsCard>
  );
}

/** How many renamed notes the result names before it only counts the rest. */
const RENAMED_SHOWN = 3;

/** What the result says of notes written under another name, or nothing. */
function renamedText(renamed: ReadonlyArray<ExportRename>): string {
  if (renamed.length === 0) return "";
  const shown = renamed.slice(0, RENAMED_SHOWN).map((r) => `"${r.to}"`);
  const rest = renamed.length - shown.length;
  const names = rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
  return renamed.length === 1
    ? ` One note had the same name as another note in the same place, so it was saved as ${names}.`
    : ` ${renamed.length} notes had the same name as another note in the same place, so they were saved as ${names}.`;
}

/** Trigger a browser download of the zip archive. */
function downloadZip(zip: Uint8Array): void {
  const blob = new Blob([zip as BlobPart], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "superstow-export.zip";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
