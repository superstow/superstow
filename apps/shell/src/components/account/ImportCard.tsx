import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  For,
  on,
  onMount,
  Show,
} from "solid-js";
import { Button } from "@/components/primitives/Button";
import { ACCESS_LEVELS } from "@/lib/folders/access-levels";
import { enableFolderSettingsOnClient, rulesRevision } from "@/lib/folders/settings-store";
import {
  activeImport,
  clearFinishedImport,
  type FinishedImport,
  finishedImport,
  type ImportSource,
  importRunning,
  startImport,
  stopImport,
} from "@/lib/notes/import-run";
import { frontmatterLinks } from "@/lib/notes/links";
import { type ExportManifest, manifestToImportMap } from "@/lib/notes/markdown-export";
import {
  buildImportPlan,
  type ImportPlan,
  type ImportWarning,
  SKIPPING_WARNINGS,
} from "@/lib/notes/markdown-import";
import type { ImportProgress, ImportResult } from "@/lib/notes/markdown-import-apply";
import {
  failureListText,
  formatCount,
  type ImportFailure,
  summariseFailures,
} from "@/lib/notes/markdown-import-failures";
import {
  type ImportSelection,
  readImportArchive,
  readPickedFolder,
} from "@/lib/notes/markdown-import-files";
import { parentFolder } from "@/lib/notes/paths";
import { transport } from "@/lib/transport";
import type { DefaultLevelPreview } from "@/lib/transport/types";
import { createCopy } from "@/lib/ui/copy";
import { loadedLatest } from "@/lib/ui/held-latest";
import { SettingMessage, SettingsCard } from "./SettingsCard";

/** What the advisory counts. */
type AdvisoryCounts = {
  readonly hiddenSkipped: number;
  /** Frontmatter links that did not resolve (plan-time or post-run). */
  readonly unresolvedRefs: number;
  /** Notes carrying unmodeled frontmatter. */
  readonly complexNotes: number;
  /** Files the plan leaves out; listed apart, but the header must not say
   *  nothing is rejected. */
  readonly notImported?: number;
};

/** The pre- and post-import advisory: information only, nothing is rejected.
 *  The preview shows plan-time estimates; the result stage shows post-run
 *  actuals. Same copy, same styling, same testid. Absent when it has nothing
 *  to list. */
function AdvisoryPanel(props: AdvisoryCounts) {
  // One entry per line the panel can show, in display order; a line shows
  // when its count is above zero, and the panel when any line does.
  const lines = createMemo(() => advisoryLines(props).filter((line) => line.count > 0));
  return (
    <Show when={lines().length > 0}>
      <div class="border border-warning/20 bg-warning-soft rounded-md px-4 py-3 flex flex-col gap-2">
        <Show
          when={(props.notImported ?? 0) === 0}
          fallback={
            <p class="m-0 font-sans text-caption text-fg-secondary">
              <span class="text-fg font-medium">Advisory.</span> These import; they are worth a
              glance afterwards.
            </p>
          }
        >
          <p class="m-0 font-sans text-caption text-fg-secondary">
            <span class="text-fg font-medium">Advisory. Nothing is rejected.</span> Everything
            imports; these are worth a glance afterwards.
          </p>
        </Show>
        <For each={lines()}>
          {(line) => (
            <p class="m-0 font-sans text-caption text-fg-secondary" data-testid={line.testid}>
              {line.text}
            </p>
          )}
        </For>
      </div>
    </Show>
  );
}

type AdvisoryLine = { readonly count: number; readonly testid?: string; readonly text: string };

/** Every advisory line with its count, whether or not it applies. A new line
 *  is added here and nowhere else. */
function advisoryLines(counts: AdvisoryCounts): AdvisoryLine[] {
  const links = (n: number) => `${formatCount(n)} link${n === 1 ? "" : "s"} in properties`;
  const complex = counts.complexNotes;
  return [
    {
      count: counts.hiddenSkipped,
      testid: "import-hidden-skipped",
      text: `${skippedHidden(counts.hiddenSkipped)}, as other markdown editors hide them (app settings, trash and the like).`,
    },
    {
      count: counts.unresolvedRefs,
      testid: "import-links-unresolved",
      text: `${links(counts.unresolvedRefs)} did not resolve, kept as written.`,
    },
    {
      count: complex,
      text: `${formatCount(complex)} note${complex === 1 ? "" : "s"} ${complex === 1 ? "carries" : "carry"} properties the app can't show as fields, kept as written and given back on export.`,
    },
  ];
}

/** The three stages an import goes through, named for the step indicator. */
const STEPS = ["Choose folder", "Review", "Import"] as const;
type Step = 1 | 2 | 3;

/** "11 files in hidden folders skipped", for the preview and the error. */
function skippedHidden(count: number): string {
  return `${formatCount(count)} file${count === 1 ? "" : "s"} in hidden folders skipped`;
}

type Stage =
  | { kind: "resting" }
  | ({ kind: "preview" } & ImportSource)
  | ({ kind: "result" } & Omit<FinishedImport, "accountId">)
  | { kind: "error"; message: string };

/** Just what an import is started from, out of a stage or a run. */
function sourceOf({ plan, sourceName, manifest, hidden }: ImportSource): ImportSource {
  return { plan, sourceName, manifest, hidden };
}

/**
 * Settings → Import. The owner path (warnings, never blocks; nothing rejected):
 * bring a folder or .zip of markdown notes, preview what parsed, then a thoughtful
 * serial apply. Bodies are encrypted in the browser before upload. A markdown
 * importer first; rich-markdown vaults are the best-supported case, not the boundary.
 */
export function ImportCard() {
  // The run itself lives in `import-run`, so it outlasts this card: locking
  // the vault leaves the page, and its result is still here after unlocking.
  // A card mounted mid-run shows that run.
  const running = activeImport();
  const [stage, setStage] = createSignal<Stage>(
    running ? { kind: "preview", ...sourceOf(running) } : { kind: "resting" },
  );
  /** The stage, while it is the one of this kind. */
  function stageOf<K extends Stage["kind"]>(kind: K): Extract<Stage, { kind: K }> | null {
    const s = stage();
    return s.kind === kind ? (s as Extract<Stage, { kind: K }>) : null;
  }
  const busy = importRunning;
  // How far the serial apply has got. A real vault is around a thousand notes
  // and a minute of wall clock, and an import is the one operation where a user
  // is already uneasy about what is happening to their notes -- silence there
  // reads as a hang rather than as work.
  const progress = (): ImportProgress | null => activeImport()?.progress ?? null;
  const waiting = () => activeImport()?.waiting === true;
  // A run that ended, here or before this card mounted, shows its result.
  createEffect(
    on(finishedImport, (done) => {
      if (done) {
        setStage({ kind: "result", result: done.result, hidden: done.hidden, locked: done.locked });
      }
    }),
  );
  let folderInput: HTMLInputElement | undefined;
  let zipInput: HTMLInputElement | undefined;

  const step = createMemo<Step>(() => {
    const s = stage();
    if (s.kind === "preview") return busy() ? 3 : 2;
    return s.kind === "result" ? 3 : 1;
  });

  async function toPreview(
    { files, hidden }: ImportSelection,
    sourceName: string,
    manifest: ExportManifest | null,
  ) {
    if (files.length === 0) {
      setStage({
        kind: "error",
        message:
          hidden > 0
            ? `No markdown files found outside hidden folders (${skippedHidden(hidden)}).`
            : "No markdown files found in that selection.",
      });
      return;
    }
    // Links to notes already here count as resolved, as the result counts them.
    // Unread, they count as they would in an empty vault.
    const vault = await transport.notes.list().catch(() => []);
    setStage({
      kind: "preview",
      plan: buildImportPlan(files, vault),
      sourceName,
      manifest,
      hidden,
    });
  }

  async function onFolderChange(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const list = Array.from(input.files ?? []);
    input.value = "";
    if (list.length === 0) return;
    const selection = await readPickedFolder(
      list.map((f) => ({ relativePath: f.webkitRelativePath || f.name, read: () => f.text() })),
    );
    const root = list[0]?.webkitRelativePath.split("/")[0] ?? "folder";
    await toPreview(selection, root, null);
  }

  async function onZipChange(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = "";
    if (!file) return;
    try {
      const { manifest, ...selection } = readImportArchive(
        new Uint8Array(await file.arrayBuffer()),
      );
      await toPreview(selection, file.name, manifest);
    } catch {
      setStage({ kind: "error", message: "That .zip could not be read." });
    }
  }

  async function runImport(source: ImportSource) {
    if (!transport.isUnlocked()) {
      setStage({
        kind: "error",
        message: "Your notes are locked. Unlock them first, then import.",
      });
      return;
    }
    await startImport(source);
  }

  /** Cancel before it starts; stop it while it runs. */
  function cancel() {
    if (importRunning()) stopImport();
    else setStage({ kind: "resting" });
  }

  return (
    <SettingsCard
      title="Import"
      description={
        <>
          Bring a folder or <span class="font-mono">.zip</span> of markdown notes, from any tool
          that exports markdown. Properties, links and folder structure come across as they are.
        </>
      }
    >
      <ImportSteps current={step()} />

      <Show when={stage().kind === "resting"}>
        <RestingState
          onPickFolder={() => folderInput?.click()}
          onPickZip={() => zipInput?.click()}
        />
      </Show>

      <Show when={stageOf("preview")}>
        {(s) => (
          <PreviewState
            plan={s().plan}
            sourceName={s().sourceName}
            manifest={s().manifest}
            hiddenSkipped={s().hidden}
            busy={busy()}
            progress={progress()}
            waiting={waiting()}
            onCancel={cancel}
            onImport={() => void runImport(sourceOf(s()))}
          />
        )}
      </Show>

      <Show when={stageOf("result")}>
        {(s) => (
          <ResultState
            result={s().result}
            hidden={s().hidden}
            locked={s().locked}
            onDone={() => {
              clearFinishedImport();
              setStage({ kind: "resting" });
            }}
          />
        )}
      </Show>

      <Show when={stageOf("error")}>
        {(s) => (
          <div class="flex flex-col items-start gap-3">
            <SettingMessage tone="error">{s().message}</SettingMessage>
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
    </SettingsCard>
  );
}

/** Where the import is: choose what to bring, review it, then import it. */
function ImportSteps(props: { current: Step }) {
  return (
    <ol
      class="flex flex-wrap items-center gap-x-4 gap-y-1 list-none m-0 mb-4 p-0"
      aria-label="Import steps"
    >
      <For each={STEPS}>
        {(label, i) => {
          const n = (i() + 1) as Step;
          const here = () => n === props.current;
          return (
            <li
              class="flex items-center gap-1.5 font-sans text-caption"
              classList={{ "text-fg font-medium": here(), "text-fg-tertiary": !here() }}
              aria-current={here() ? "step" : undefined}
            >
              <span
                class="inline-flex items-center justify-center w-4 h-4 rounded-full border font-mono text-[10px] tabular-nums"
                classList={{ "border-fg": here(), "border-hairline-1": !here() }}
              >
                {n}
              </span>
              {label}
            </li>
          );
        }}
      </For>
    </ol>
  );
}

function RestingState(props: { onPickFolder: () => void; onPickZip: () => void }) {
  return (
    <div class="flex flex-col gap-4">
      <p class="m-0 font-sans text-caption text-fg-tertiary">
        Vaults from rich-markdown apps get the deepest treatment: wikilink refs, callouts and plugin
        properties are kept intact.
      </p>
      <div class="border border-dashed border-hairline-1 rounded-md bg-surface-2 px-5 py-7 text-center">
        <div class="font-sans text-ui text-fg mb-3">Choose a folder or .zip of markdown</div>
        <div class="flex gap-2 justify-center">
          <Button variant="primary" size="sm" onClick={props.onPickFolder}>
            Choose folder
          </Button>
          <Button variant="secondary" size="sm" onClick={props.onPickZip}>
            Choose .zip
          </Button>
        </div>
      </div>
      <p class="m-0 font-sans text-caption text-fg-tertiary">
        Notes, titles, folder names and properties are encrypted in your browser before upload.
      </p>
    </div>
  );
}

function Metric(props: { label: string; value: number; warn?: boolean }) {
  return (
    <div class="bg-surface-2 rounded-md px-3 py-2.5">
      <div class="font-sans text-caption text-fg-tertiary">{props.label}</div>
      <div
        class="font-sans text-h3 font-medium mt-0.5 tabular-nums"
        classList={{ "text-warning": props.warn }}
      >
        {formatCount(props.value)}
      </div>
    </div>
  );
}

/** What the default level shares of each plan, as last read. Kept by plan, which
 *  the run holds on to, so a card that comes back mid-run still has it. */
const sharedByPlan = new WeakMap<ImportPlan, Promise<DefaultLevelPreview>>();

/** Read it for `plan`. A read that fails gives the answer before it, if any. */
function readShared(plan: ImportPlan, paths: string[]): Promise<DefaultLevelPreview> {
  const before = sharedByPlan.get(plan);
  const asked = transport.folders.settings.previewDefaultLevel(paths);
  const answer = before ? asked.catch(() => before) : asked;
  sharedByPlan.set(plan, answer);
  return answer;
}

function PreviewState(props: {
  plan: ImportPlan;
  sourceName: string;
  /** The export manifest that came with it, if any. */
  manifest: ExportManifest | null;
  /** Markdown files left out for being in a hidden folder. */
  hiddenSkipped: number;
  busy: boolean;
  /** How far the serial apply has got, or null when it is not running. */
  progress: ImportProgress | null;
  /** Paused until the network answers again. */
  waiting: boolean;
  onCancel: () => void;
  onImport: () => void;
}) {
  const folders = createMemo(() => {
    const set = new Set<string>();
    for (const n of props.plan.notes) {
      const parent = parentFolder(n.path);
      if (parent) set.add(parent);
    }
    return set.size;
  });
  // Each link that did not resolve is a warning of its own.
  const needsLook = () => props.plan.stats.refsDetected - props.plan.stats.refsResolvable;
  // Files the plan leaves out (a path or size the upload refuses), and the
  // notes it changes on the way in, listed before anything is sent.
  const notImported = createMemo(() => props.plan.warnings.filter(isSkipping));
  const renamed = createMemo(() => props.plan.warnings.filter((w) => w.kind === "trimmed_path"));
  const keptAside = createMemo(() =>
    props.plan.notes.flatMap((n) => n.keptAside.map((k) => ({ path: n.path, text: k.reason }))),
  );
  // Hidden-folder files plus any the plan leaves out.
  const skipped = () => props.hiddenSkipped + props.plan.stats.notImported;
  // Notes the manifest names, by source path: the run matches them by id and
  // creates none of them, so they are not counted as to import. Matched
  // exactly as the run does.
  const present = createMemo((): ReadonlySet<string> => {
    if (props.manifest === null) return new Set();
    const ids = manifestToImportMap(props.manifest);
    return new Set(props.plan.notes.filter((n) => ids.has(n.sourcePath)).map((n) => n.sourcePath));
  });
  const toCreate = () => props.plan.stats.total - present().size;
  // What the default level for new notes shares of the notes this run makes, in
  // the order it makes them. Not known, or nothing: no line. Worked out again
  // when the rules or the default change, until the run starts: its own writes
  // change the rules, and what it has shared so far would no longer count.
  onMount(enableFolderSettingsOnClient);
  const [read] = createResource(
    () => {
      const revision = rulesRevision();
      if (revision === null) return null;
      return props.busy ? "running" : { revision };
    },
    (asked) =>
      asked === "running"
        ? (sharedByPlan.get(props.plan) ?? null)
        : readShared(
            props.plan,
            props.plan.notes.filter((n) => !present().has(n.sourcePath)).map((n) => n.path),
          ),
    // The preview arrives on a page already up. Without a value to start from,
    // the first read would take the whole page away until it landed, and bring
    // it back scrolled to the top.
    { initialValue: null },
  );
  const shares = loadedLatest(read);
  const refTargets = (note: ImportPlan["notes"][number]) => frontmatterLinks(note.frontmatter);

  return (
    <div class="flex flex-col gap-4">
      <div class="flex items-center gap-2">
        <span class="font-sans text-ui font-medium text-fg">Preview import</span>
        <span class="flex-1" />
        <span class="font-mono text-caption text-fg-tertiary truncate">{props.sourceName}</span>
      </div>

      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Metric label="Notes" value={props.plan.stats.total} />
        <Metric label="Folders to paths" value={folders()} />
        <Metric
          label="Refs resolved"
          value={props.plan.stats.refsResolvable + props.plan.stats.textRefsResolvable}
        />
        <Metric label="Needs a look" value={needsLook()} warn={needsLook() > 0} />
      </div>

      <div>
        <div class="flex items-baseline gap-2 mb-2">
          <p class="eyebrow-label m-0">Notes</p>
          <span class="flex-1" />
          <span
            class="font-mono text-[11px] text-fg-tertiary tabular-nums"
            data-testid="import-counts"
          >
            {formatCount(props.plan.stats.total + skipped())} found, {formatCount(skipped())}{" "}
            skipped
            <Show when={present().size > 0}>, {formatCount(present().size)} already present</Show>,{" "}
            {formatCount(toCreate())} to import
          </span>
        </div>
        {/* Every note, in a box that scrolls rather than growing the page. */}
        <div class="border border-hairline-3 rounded-md max-h-[280px] overflow-y-auto">
          <For each={props.plan.notes}>
            {(note) => (
              <div
                class="flex items-center gap-2.5 px-3 py-2 border-b border-hairline-3 last:border-b-0"
                data-testid="import-note-row"
              >
                <span class="font-mono text-caption text-fg flex-1 min-w-0 truncate">
                  {note.path}
                </span>
                <Show when={present().has(note.sourcePath)}>
                  <span class="font-mono text-[11px] text-fg-tertiary shrink-0">
                    already present
                  </span>
                </Show>
                <Show when={refTargets(note).length > 0}>
                  <span class="font-mono text-[11px] text-fg-tertiary shrink-0">
                    {refTargets(note).length} ref{refTargets(note).length === 1 ? "" : "s"}
                  </span>
                </Show>
              </div>
            )}
          </For>
        </div>
      </div>

      <Show when={shares()}>
        {(s) => (
          <Show when={s().notes > 0 || ruledCount(s()) > 0}>
            <p class="m-0 font-sans text-ui text-fg-secondary" data-testid="import-default-level">
              <Show when={ruledCount(s()) > 0}>
                {countOf(ruledCount(s()), "note")} {ruledCount(s()) === 1 ? "goes" : "go"} into
                folders shared with agents
                <Show when={s().underRules.trusted > 0}>
                  {" "}
                  ({formatCount(s().underRules.trusted)}{" "}
                  {s().underRules.trusted === ruledCount(s()) ? "at" : "of them at"} Trusted)
                </Show>
                .{" "}
              </Show>
              <Show when={s().notes > 0}>
                Your default level,{" "}
                {ACCESS_LEVELS.find((l) => l.access === s().level)?.label ?? s().level}, shares{" "}
                {countOf(s().notes, "new note")}
                <Show when={s().folders > 0}> and {countOf(s().folders, "folder")}</Show> with
                agents.{" "}
              </Show>
              Change this under Agent access before you import to keep them private.
            </p>
          </Show>
        )}
      </Show>

      <NoticeList
        title="Not imported"
        note="These can't be stored, so nothing is sent for them."
        testid="import-not-imported"
        items={notImported().map(warningItem)}
      />
      <NoticeList
        title="Kept aside"
        note="Not usable as fields, so kept as written and given back on export."
        testid="import-kept-aside"
        items={keptAside()}
      />
      <NoticeList
        title="Renamed"
        note="A name can't start or end with a space."
        testid="import-renamed"
        items={renamed().map(warningItem)}
      />

      <AdvisoryPanel
        hiddenSkipped={props.hiddenSkipped}
        unresolvedRefs={needsLook()}
        complexNotes={props.plan.stats.complexNotes}
        notImported={props.plan.stats.notImported}
      />

      <Show when={props.progress}>
        {(p) => (
          <div class="flex flex-col gap-1.5 min-w-0" data-testid="import-progress">
            <div class="flex items-center gap-3 min-w-0">
              <div
                class="h-[3px] flex-1 bg-hairline-3 rounded-sm overflow-hidden"
                role="progressbar"
                aria-valuenow={p().done}
                aria-valuemin={0}
                aria-valuemax={p().total}
                aria-label="Importing notes"
              >
                <div
                  class="h-full bg-fg-tertiary transition-[width] duration-fast ease-superstow"
                  style={{ width: `${p().total === 0 ? 0 : (p().done / p().total) * 100}%` }}
                />
              </div>
              {/* A count, not just a bar. A thousand notes at a steady rate is
                  the case that matters, and "412 of 981" answers both "is it
                  moving" and "how long is left" where a bar only answers the
                  first. */}
              <span class="font-mono text-[11px] text-fg-tertiary shrink-0 tabular-nums">
                {`${formatCount(p().done)} of ${formatCount(p().total)}`}
              </span>
            </div>
            <Show when={p().path}>
              <span
                class="font-mono text-[11px] text-fg-tertiary truncate"
                data-testid="import-current-file"
              >
                {p().path}
              </span>
            </Show>
            {/* A drop pauses the run rather than failing what is left; it
                carries on by itself, and Stop still stops it. The status region
                stays in place and only its text changes: one added already
                filled is often not read out. It shares a block with the line
                under it, so while empty it adds no gap. */}
            <div class="flex flex-col min-w-0">
              <p
                class="m-0 font-sans text-caption text-warning"
                classList={{ "mb-1.5": props.waiting }}
                role="status"
                data-testid="import-waiting"
              >
                <Show when={props.waiting}>Waiting for the network…</Show>
              </p>
              <p class="m-0 font-sans text-caption text-fg-tertiary" data-testid="import-keep-open">
                Keep this tab open until the import finishes.
              </p>
            </div>
          </div>
        )}
      </Show>

      <div class="flex items-center gap-2">
        {/* While it runs, Cancel stops it after the note in hand. */}
        <Button variant="secondary" size="sm" onClick={props.onCancel}>
          {props.busy ? "Stop" : "Cancel"}
        </Button>
        <span class="flex-1" />
        <Button variant="primary" size="sm" disabled={props.busy} onClick={props.onImport}>
          {props.busy
            ? "Importing…"
            : `Import ${formatCount(toCreate())} note${toCreate() === 1 ? "" : "s"}`}
        </Button>
      </div>
    </div>
  );
}

const isSkipping = (w: ImportWarning) => SKIPPING_WARNINGS.has(w.kind);
const warningItem = (w: ImportWarning): NoticeItem => ({ path: w.path, text: w.message });

type NoticeItem = { readonly path: string; readonly text: string };

/** A titled list of what the preview found, one line per item, in a box that
 *  scrolls rather than growing the page. Absent when it has nothing to list. */
function NoticeList(props: {
  title: string;
  note: string;
  testid: string;
  items: ReadonlyArray<NoticeItem>;
}) {
  return (
    <Show when={props.items.length > 0}>
      <div data-testid={props.testid}>
        <div class="flex items-baseline gap-2 mb-1">
          <p class="eyebrow-label m-0">{props.title}</p>
          <span class="font-mono text-[11px] text-fg-tertiary tabular-nums">
            {formatCount(props.items.length)}
          </span>
        </div>
        <p class="m-0 mb-2 font-sans text-caption text-fg-tertiary">{props.note}</p>
        <ul class="list-none m-0 p-0 border border-hairline-3 rounded-md max-h-[160px] overflow-y-auto">
          <For each={props.items}>
            {(item) => (
              <li class="flex gap-2.5 px-3 py-1.5 border-b border-hairline-3 last:border-b-0 min-w-0">
                <span
                  class="font-mono text-caption text-fg shrink-0 max-w-[40%] truncate"
                  title={item.path}
                >
                  {item.path}
                </span>
                <span class="font-sans text-caption text-fg-secondary min-w-0 break-words">
                  {item.text}
                </span>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}

function ResultState(props: {
  result: ImportResult;
  hidden: number;
  locked: boolean;
  onDone: () => void;
}) {
  // Post-run actuals, not the plan's estimate.
  const unresolvedRefs = createMemo(() =>
    props.result.unresolvedRefs.reduce((sum, r) => sum + r.targets.length, 0),
  );
  return (
    <div class="flex flex-col gap-4">
      <div>
        <p class="m-0 mb-1 font-sans text-body font-medium text-fg">
          {props.result.stopped ? "Import stopped" : "Import complete"}
        </p>
        <p class="m-0 font-sans text-caption text-fg-secondary" data-testid="import-result-summary">
          {formatCount(props.result.created)} note{props.result.created === 1 ? "" : "s"} imported
          <Show when={props.result.notImported > 0}>
            , {formatCount(props.result.notImported)} not imported
          </Show>
          <Show when={props.result.skipped > 0}>
            , {formatCount(props.result.skipped)} already present
          </Show>
          <Show when={props.result.failed > 0}>
            . <span class="text-warning">{formatCount(props.result.failed)} failed.</span>
          </Show>
        </p>
        <Show when={props.result.stopped}>
          <p class="m-0 mt-1 font-sans text-caption text-fg-tertiary" data-testid="import-stopped">
            {props.locked
              ? "Your vault locked, so the import stopped. The notes imported before then stay in your vault"
              : "The notes imported before you stopped stay in your vault"}
            . Importing the same folder again would add them a second time.
          </p>
        </Show>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
        <Metric label="Created" value={props.result.created} />
        <Metric label="Failed" value={props.result.failed} warn={props.result.failed > 0} />
        <Metric label="Refs resolved" value={props.result.refsResolved} />
        <Metric label="Already present" value={props.result.skipped} />
      </div>
      <AdvisoryPanel
        hiddenSkipped={props.hidden}
        unresolvedRefs={unresolvedRefs()}
        complexNotes={props.result.notesWithRaw}
        notImported={props.result.notImported}
      />
      <NoticeList
        title="Imported under another name"
        note="A note already had the name, so each of these took the next free one."
        testid="import-renamed"
        items={props.result.renamed.map((r) => ({ path: r.path, text: `Imported as "${r.as}".` }))}
      />
      <Show when={props.result.failures.length > 0}>
        <FailureList failures={props.result.failures} />
      </Show>
      {/* Only an export's own manifest matches notes, and only the notes it
          matched are counted here; a folder or another tool's .zip has none. */}
      <Show when={props.result.skipped > 0}>
        <p
          class="m-0 font-sans text-caption text-fg-tertiary"
          data-testid="import-manifest-matched"
        >
          Notes listed in the export's manifest are matched by their note ids, so they are not
          created again.
        </p>
      </Show>
      <div class="flex">
        <span class="flex-1" />
        <Button variant="primary" size="sm" onClick={props.onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

/** Rows the failure list shows before "Show all". */
const FAILURE_ROWS_SHOWN = 20;

/**
 * What failed, for a run that lost the server as much as for one bad note: a
 * line per cause with its count, then the first rows, the rest behind "Show
 * all". A collapsed row is not rendered, so a run with thousands of failures
 * costs twenty rows until someone asks for the rest. "Copy list" keeps the
 * whole list, each note's own message included.
 */
function FailureList(props: { failures: ReadonlyArray<ImportFailure> }) {
  const listId = createUniqueId();
  const [expanded, setExpanded] = createSignal(false);
  const { copied, copy } = createCopy();
  const clauses = createMemo(() => summariseFailures(props.failures));
  const total = () => props.failures.length;
  const shown = createMemo(() =>
    expanded() ? props.failures : props.failures.slice(0, FAILURE_ROWS_SHOWN),
  );

  return (
    <div class="flex flex-col gap-2 min-w-0" data-testid="import-failures">
      <div class="flex items-start gap-2 min-w-0">
        <p
          class="m-0 flex-1 min-w-0 font-sans text-caption text-fg-secondary"
          data-testid="import-failure-summary"
        >
          <For each={clauses()}>
            {(clause, i) => (
              <>
                {i() > 0 ? ". " : ""}
                <span class="text-warning font-medium">{clause.lead}:</span>{" "}
                {clause.groups.map((g) => `${formatCount(g.count)} ${g.reason}`).join("; ")}
              </>
            )}
          </For>
        </p>
        {/* Always in the page, so the confirmation is read out when it lands. */}
        <span class="shrink-0 font-sans text-caption text-fg-tertiary leading-7" role="status">
          {copied() === "list" ? "Copied" : ""}
        </span>
        <Button
          variant="secondary"
          size="sm"
          class="shrink-0"
          onClick={() => void copy(failureListText(props.failures), "list")}
        >
          Copy list
        </Button>
      </div>

      {/* In a box that scrolls rather than growing the page, like the preview. */}
      <ul
        id={listId}
        class="list-none m-0 p-0 border border-hairline-3 rounded-md max-h-[280px] overflow-y-auto"
        aria-label="Failed notes"
        // A scrolling box has to be reachable to scroll it from the keyboard.
        tabindex="0"
      >
        <For each={shown()}>
          {(f) => (
            <li
              class="flex flex-col gap-0.5 px-3 py-2 border-b border-hairline-3 last:border-b-0 min-w-0"
              data-testid="import-failure-row"
            >
              <span class="font-mono text-caption text-fg truncate" title={f.path}>
                {f.path}
              </span>
              <span class="font-sans text-caption text-fg-tertiary break-words">{f.message}</span>
            </li>
          )}
        </For>
      </ul>

      <Show when={total() > FAILURE_ROWS_SHOWN}>
        <div>
          <Button
            variant="secondary"
            size="sm"
            aria-expanded={expanded()}
            aria-controls={listId}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded() ? "Show fewer" : `Show all (${formatCount(total())})`}
          </Button>
        </div>
      </Show>
    </div>
  );
}

/** Notes going where a rule already shares them, at any level. */
function ruledCount(preview: DefaultLevelPreview): number {
  return preview.underRules.shared + preview.underRules.trusted;
}

/** "1 note", "3 notes". */
function countOf(n: number, noun: string): string {
  return `${formatCount(n)} ${noun}${n === 1 ? "" : "s"}`;
}
