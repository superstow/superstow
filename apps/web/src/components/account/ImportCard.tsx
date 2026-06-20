import { createMemo, createSignal, For, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { api } from "@/lib/api/client";
import { adForSnapshot, encryptEnvelope, getContentKey } from "@/lib/crypto";
import { type ExportManifest, manifestToImportMap } from "@/lib/notes/markdown-export";
import { buildImportPlan, type ImportFile, type ImportPlan } from "@/lib/notes/markdown-import";
import {
  applyImport,
  type ImportApplyDeps,
  type ImportResult,
} from "@/lib/notes/markdown-import-apply";
import { filesFromEntries, readImportArchive } from "@/lib/notes/markdown-import-files";
import { refetchNotes } from "@/lib/notes/store";

const textEncoder = new TextEncoder();
const MAX_ROWS = 80;

function mintNoteId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return `note_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

type Stage =
  | { kind: "resting" }
  | {
      kind: "preview";
      plan: ImportPlan;
      sourceName: string;
      manifest: ExportManifest | null;
    }
  | { kind: "result"; result: ImportResult }
  | { kind: "error"; message: string };

/**
 * Settings → Import. The owner path (warnings, never blocks; nothing rejected):
 * bring a folder or .zip of markdown notes, preview what parsed, then a calm
 * serial apply. Bodies are encrypted in the browser before upload. A markdown
 * importer first; rich-markdown vaults are the best-supported case, not the boundary.
 */
export function ImportCard() {
  const [stage, setStage] = createSignal<Stage>({ kind: "resting" });
  const [busy, setBusy] = createSignal(false);
  let folderInput: HTMLInputElement | undefined;
  let zipInput: HTMLInputElement | undefined;

  function toPreview(files: ImportFile[], sourceName: string, manifest: ExportManifest | null) {
    if (files.length === 0) {
      setStage({ kind: "error", message: "No markdown files found in that selection." });
      return;
    }
    setStage({ kind: "preview", plan: buildImportPlan(files), sourceName, manifest });
  }

  async function onFolderChange(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const list = Array.from(input.files ?? []);
    input.value = "";
    if (list.length === 0) return;
    const entries = await Promise.all(
      list.map(async (f) => ({
        relativePath: f.webkitRelativePath || f.name,
        text: await f.text(),
      })),
    );
    const root = list[0]?.webkitRelativePath.split("/")[0] ?? "folder";
    toPreview(filesFromEntries(entries), root, null);
  }

  async function onZipChange(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      const { files, manifest } = readImportArchive(new Uint8Array(await file.arrayBuffer()));
      toPreview(files, file.name, manifest);
    } catch {
      setStage({ kind: "error", message: "That .zip could not be read." });
    }
  }

  async function runImport(plan: ImportPlan, manifest: ExportManifest | null) {
    const key = getContentKey();
    if (!key) {
      setStage({
        kind: "error",
        message: "Your notes are locked. Unlock them first, then import.",
      });
      return;
    }
    setBusy(true);
    // Folders already promoted to a project (from a prior import) — so a
    // re-import doesn't mint duplicate projects. Best-effort: on failure we
    // treat none as bound and let the server's idempotent upsert sort it out.
    const boundFolders = await api.folders.projects
      .list()
      .then((rows) => new Set(rows.map((r) => r.folder_path)))
      .catch(() => new Set<string>());
    const deps: ImportApplyDeps = {
      mintNoteId,
      manifest: manifest ? manifestToImportMap(manifest) : undefined,
      existingProjectFolders: boundFolders,
      createBinding: (folderPath, projectNoteId) =>
        api.folders.projects.upsert(folderPath, projectNoteId).then(() => {}),
      createNote: async ({ noteId, type, body }) => {
        const snapshotId = crypto.randomUUID();
        const ciphertext = encryptEnvelope(
          textEncoder.encode(body),
          key,
          adForSnapshot(noteId, snapshotId),
        );
        await api.notes.create({
          note_id: noteId,
          type,
          initial_snapshot: {
            snapshot_id: snapshotId,
            ciphertext,
            nonce: "",
            associated_data: "",
            op_count: 0,
          },
          initial_ops: [],
        });
      },
      updateMetadata: (noteId, patch) => api.notes.updateMetadata(noteId, patch).then(() => {}),
    };
    try {
      const result = await applyImport(plan, deps);
      refetchNotes();
      setStage({ kind: "result", result });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Import</span>}>
      <Show when={stage().kind === "resting"}>
        <RestingState
          onPickFolder={() => folderInput?.click()}
          onPickZip={() => zipInput?.click()}
        />
      </Show>

      <Show
        when={stage().kind === "preview" ? (stage() as Extract<Stage, { kind: "preview" }>) : null}
      >
        {(s) => (
          <PreviewState
            plan={s().plan}
            sourceName={s().sourceName}
            busy={busy()}
            onCancel={() => setStage({ kind: "resting" })}
            onImport={() => void runImport(s().plan, s().manifest)}
          />
        )}
      </Show>

      <Show
        when={stage().kind === "result" ? (stage() as Extract<Stage, { kind: "result" }>) : null}
      >
        {(s) => <ResultState result={s().result} onDone={() => setStage({ kind: "resting" })} />}
      </Show>

      <Show when={stage().kind === "error" ? (stage() as Extract<Stage, { kind: "error" }>) : null}>
        {(s) => (
          <div class="flex flex-col gap-3">
            <p class="font-sans text-caption text-danger">{s().message}</p>
            <Button variant="secondary" size="sm" onClick={() => setStage({ kind: "resting" })}>
              Back
            </Button>
          </div>
        )}
      </Show>

      {/* hidden native pickers behind the styled buttons */}
      <input
        ref={folderInput}
        type="file"
        // @ts-expect-error webkitdirectory is a non-standard but widely-supported attr
        webkitdirectory=""
        multiple
        class="hidden"
        onChange={(e) => void onFolderChange(e)}
      />
      <input
        ref={zipInput}
        type="file"
        accept=".zip,application/zip"
        class="hidden"
        onChange={(e) => void onZipChange(e)}
      />
    </Card>
  );
}

function RestingState(props: { onPickFolder: () => void; onPickZip: () => void }) {
  return (
    <div class="flex flex-col">
      <p class="font-sans text-caption text-fg-secondary mb-2 max-w-prose">
        Bring a folder or <span class="font-mono text-[12.5px]">.zip</span> of markdown notes, from
        any tool that exports markdown. Frontmatter, links and folder structure come across as they
        are.
      </p>
      <p class="font-sans text-[12.5px] text-fg-tertiary mb-4 max-w-prose">
        Vaults from rich-markdown apps get the deepest treatment: wikilink refs, callouts and plugin
        frontmatter are kept intact.
      </p>
      <div class="border border-dashed border-hairline-1 rounded-md bg-surface-2 px-5 py-7 text-center">
        <div class="font-sans text-[13px] text-fg mb-3">Choose a folder or .zip of markdown</div>
        <div class="flex gap-2 justify-center">
          <Button variant="secondary" size="sm" onClick={props.onPickFolder}>
            Choose folder
          </Button>
          <Button variant="secondary" size="sm" onClick={props.onPickZip}>
            Choose .zip
          </Button>
        </div>
      </div>
      <p class="font-sans text-caption text-fg-tertiary mt-3">
        Notes are encrypted in your browser before upload. The server only ever holds ciphertext.
      </p>
    </div>
  );
}

function Metric(props: { label: string; value: number; warn?: boolean }) {
  return (
    <div class="bg-surface-2 rounded-md px-3 py-2.5">
      <div class="font-sans text-[11px] text-fg-tertiary">{props.label}</div>
      <div
        class="font-sans text-[20px] font-medium mt-0.5"
        classList={{ "text-warning": props.warn }}
      >
        {props.value}
      </div>
    </div>
  );
}

function PreviewState(props: {
  plan: ImportPlan;
  sourceName: string;
  busy: boolean;
  onCancel: () => void;
  onImport: () => void;
}) {
  const folders = createMemo(() => {
    const set = new Set<string>();
    for (const n of props.plan.notes) {
      const slash = n.path.lastIndexOf("/");
      if (slash > 0) set.add(n.path.slice(0, slash));
    }
    return set.size;
  });
  const needsLook = createMemo(
    () => props.plan.warnings.filter((w) => w.kind === "unresolved_ref").length,
  );
  const breakdown = createMemo(() => {
    const counts = new Map<string, number>();
    for (const n of props.plan.notes) counts.set(n.type, (counts.get(n.type) ?? 0) + 1);
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([type, count]) => `${count} ${type}`)
      .join(" · ");
  });
  const rows = createMemo(() => props.plan.notes.slice(0, MAX_ROWS));
  const hidden = createMemo(() => Math.max(0, props.plan.notes.length - MAX_ROWS));
  const refTargets = (note: ImportPlan["notes"][number]) =>
    note.pendingRefs.flatMap((r) => r.targets);

  return (
    <div class="flex flex-col gap-4">
      <div class="flex items-center gap-2">
        <span class="font-serif text-[16px]">Preview import</span>
        <span class="flex-1" />
        <span class="font-mono text-[11.5px] text-fg-tertiary truncate">{props.sourceName}</span>
      </div>

      <div class="grid grid-cols-4 gap-2">
        <Metric label="Notes" value={props.plan.stats.total} />
        <Metric label="Folders to paths" value={folders()} />
        <Metric label="Refs resolved" value={props.plan.stats.refsResolvable} />
        <Metric label="Needs a look" value={needsLook()} warn={needsLook() > 0} />
      </div>

      <p class="font-mono text-[11.5px] text-fg-secondary">{breakdown()}</p>

      <div>
        <p class="font-mono text-[11px] uppercase tracking-wider text-fg-tertiary mb-1.5">
          Notes to create
        </p>
        <div class="border border-hairline-3 rounded-md overflow-hidden max-h-[280px] overflow-y-auto">
          <For each={rows()}>
            {(note) => (
              <div class="flex items-center gap-2.5 px-3 py-2 border-b border-hairline-3 last:border-b-0">
                <span class="font-mono text-[12px] text-fg flex-1 min-w-0 truncate">
                  {note.path}
                </span>
                <span
                  class="font-mono text-[10.5px] px-1.5 py-0.5 rounded-sm"
                  classList={{
                    "bg-accent-soft text-accent-text": note.type !== "imported",
                    "border border-dashed border-hairline-1 text-fg-tertiary":
                      note.type === "imported",
                  }}
                >
                  {note.type}
                </span>
                <Show when={refTargets(note).length > 0}>
                  <span class="font-mono text-[11px] text-fg-tertiary shrink-0">
                    {refTargets(note).length} ref{refTargets(note).length === 1 ? "" : "s"}
                  </span>
                </Show>
              </div>
            )}
          </For>
          <Show when={hidden() > 0}>
            <div class="px-3 py-2 font-mono text-[11px] text-fg-tertiary">+{hidden()} more</div>
          </Show>
        </div>
      </div>

      <div class="border border-warning/20 bg-warning-soft rounded-md px-4 py-3 flex flex-col gap-2">
        <p class="font-sans text-[12.5px] text-fg-secondary">
          <span class="text-fg font-medium">Advisory. Nothing is rejected.</span> Everything
          imports; these are worth a glance afterwards.
        </p>
        <Show when={props.plan.stats.untyped > 0}>
          <p class="font-sans text-[12.5px] text-fg-secondary">
            {props.plan.stats.untyped} note{props.plan.stats.untyped === 1 ? "" : "s"} have no type,
            importing under a plain <span class="font-mono text-[11.5px]">imported</span> type.
            Re-type them whenever you like.
          </p>
        </Show>
        <Show when={needsLook() > 0}>
          <p class="font-sans text-[12.5px] text-fg-secondary">
            {needsLook()} frontmatter link{needsLook() === 1 ? "" : "s"} did not resolve, kept as
            written and flagged <span class="font-mono text-[11.5px]">unknown_ref</span>.
          </p>
        </Show>
        <Show when={props.plan.stats.complexValues > 0}>
          <p class="font-sans text-[12.5px] text-fg-secondary">
            {props.plan.stats.complexValues} note
            {props.plan.stats.complexValues === 1 ? "" : "s"} carry unmodeled frontmatter, preserved
            verbatim and round-tripped on export.
          </p>
        </Show>
      </div>

      <div class="flex items-center gap-2">
        <Button variant="ghost" size="sm" disabled={props.busy} onClick={props.onCancel}>
          Cancel
        </Button>
        <span class="flex-1" />
        <Button variant="primary" size="sm" disabled={props.busy} onClick={props.onImport}>
          {props.busy ? "Importing…" : `Import ${props.plan.stats.total} notes`}
        </Button>
      </div>
    </div>
  );
}

function ResultState(props: { result: ImportResult; onDone: () => void }) {
  const flagged = () => props.result.failures.length;
  return (
    <div class="flex flex-col gap-4">
      <div>
        <p class="font-serif text-[20px] mb-1">Import complete</p>
        <p class="font-sans text-caption text-fg-secondary">
          {props.result.created} note{props.result.created === 1 ? "" : "s"} imported
          <Show when={props.result.projectsCreated > 0}>
            , {props.result.projectsCreated} folder
            {props.result.projectsCreated === 1 ? "" : "s"} promoted to project
            {props.result.projectsCreated === 1 ? "" : "s"}
          </Show>
          <Show when={props.result.skipped > 0}>, {props.result.skipped} already present</Show>
          <Show when={props.result.failed > 0}>
            . <span class="text-warning">{props.result.failed} failed.</span>
          </Show>
        </p>
      </div>
      <div class="grid grid-cols-4 gap-2">
        <Metric label="Created" value={props.result.created} />
        <Metric label="Failed" value={props.result.failed} warn={props.result.failed > 0} />
        <Metric label="Refs resolved" value={props.result.refsResolved} />
        <Metric label="Skipped" value={props.result.skipped} />
      </div>
      <Show when={flagged() > 0}>
        <ul class="flex flex-col gap-1 list-none pl-0 m-0">
          <For each={props.result.failures}>
            {(f) => (
              <li class="font-mono text-caption text-fg-tertiary truncate">
                {f.path}: {f.message}
              </li>
            )}
          </For>
        </ul>
      </Show>
      <p class="font-sans text-caption text-fg-tertiary">
        Re-importing the same export will not create duplicates: note ids are matched from the
        manifest.
      </p>
      <div class="flex">
        <span class="flex-1" />
        <Button variant="primary" size="sm" onClick={props.onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}
