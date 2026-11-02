import { createEffect, createMemo, createSignal, For, on, onMount, Show } from "solid-js";
import { useWorkspaceUi } from "@/components/chrome/workspace-ui";
import { AccessIcon, iconKind } from "@/components/primitives/AccessIcon";
import { Button } from "@/components/primitives/Button";
import type { Folder, RuleKind } from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { useBillingSummary } from "@/lib/billing/use-billing-summary";
import { ACCESS_LEVELS, levelInfo } from "@/lib/folders/access-levels";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
  refreshFolderSettings,
} from "@/lib/folders/settings-store";
import { type AccessRule, rulesFrom } from "@/lib/folders/sharing";
import { createNotesStore } from "@/lib/notes/store";
import { folderPaths } from "@/lib/notes/tree";
import { ApiErrorResponse, transport } from "@/lib/transport";
import { SettingMessage, SettingsCard } from "./SettingsCard";

/**
 * Settings -> Agent access.
 *
 * The audit surface. The explorer is where a level gets set, one right-click
 * at a time, and after a few of those the only way to answer "what can agents
 * see, and where do their changes land?" is to walk the tree and remember.
 * This is the answer in one place, and a row takes you to its item in the
 * explorer, so a level is only ever changed there.
 *
 * It lists the decisions, not the consequences: every folder and note with a
 * level of its own, folders first. Everything beneath a folder follows it
 * unless it has its own line here, so listing every subfolder would bury the
 * few lines that matter.
 *
 * Rules are keyed on paths and stay behind when a folder moves or a note is
 * trashed. The explorer has no row to change such a rule from, so it is the
 * one thing this card still writes: Remove.
 */
export function AgentAccessCard() {
  const ui = useWorkspaceUi();
  const store = createNotesStore();
  const settings = createFolderSettingsStore().resource;
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal<string | null>(null);
  const billing = useBillingSummary();
  const trustedAllowed = () => mayMarkTrusted(billing());

  onMount(() => enableFolderSettingsOnClient());

  // `.latest`, not `settings()` — a refetch must not suspend the tree under
  // the root <Suspense> (same guardrail as the notes store).
  const rules = createMemo(() => rulesFrom(settings.latest ?? []));

  const byKind = (kind: RuleKind) =>
    rules()
      .filter((r) => r.kind === kind)
      .sort((a, b) => a.folderPath.localeCompare(b.folderPath));
  const folderRules = createMemo(() => byKind("folder"));
  const noteRules = createMemo(() => byKind("file"));

  // Declared folders, so an empty folder with a level isn't called dead. Read
  // again whenever the rules change, or a folder made since this card opened
  // would look dead the moment it gets a level. A signal rather than a
  // resource: this is a refinement, and must neither suspend nor throw.
  const [dirs, setDirs] = createSignal<ReadonlyArray<Folder> | null>(null);
  let dirsLoad = 0;
  createEffect(
    on(rules, () => {
      const load = ++dirsLoad;
      transport.folders.dirs.list().then(
        (list) => {
          if (load === dirsLoad) setDirs(list);
        },
        () => {
          /* Unknown stays unknown: no row is called dead on a failed read. */
        },
      );
    }),
  );

  // What rules can point at today. Null until both lists have loaded, so a row
  // never flashes "covers nothing" while the vault is still arriving.
  const liveKeys = createMemo(() => {
    const declared = dirs();
    if (store.resource.latest === undefined || declared === null) return null;
    const live = store.liveNotes();
    return {
      notes: new Set(live.flatMap((n) => (n.path ? [n.path] : []))),
      folders: new Set([
        ...folderPaths(live),
        ...declared.filter((d) => d.deleted_at === null).map((d) => d.folder_path),
      ]),
    };
  });
  const coversNothing = (rule: AccessRule) => {
    const keys = liveKeys();
    if (keys === null) return false;
    return !(rule.kind === "file" ? keys.notes : keys.folders).has(rule.folderPath);
  };

  function showInExplorer(rule: AccessRule) {
    if (ui?.collapsed()) ui.toggleSidebar();
    ui?.explorerActions()?.reveal(rule.folderPath, rule.kind);
  }

  async function removeRule(rule: AccessRule) {
    setError(null);
    setPending(rule.folderPath);
    try {
      await transport.folders.settings.set(rule.folderPath, null, rule.kind);
      // Every mounted surface (explorer badges, the pairing flow) refetches
      // with this one bump — never a stale view of what agents can do.
      refreshFolderSettings();
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse ? err.message : "Couldn't change what agents can do.",
      );
    } finally {
      setPending(null);
    }
  }

  const rowName = (rule: AccessRule) => (
    <span class="flex items-center gap-2.5 font-mono text-ui text-fg-secondary min-w-0">
      <AccessIcon kind={iconKind(rule.kind)} level={rule.access} class="icon-sm shrink-0" />
      <span class="truncate">{rule.folderPath}</span>
      <Show when={rule.kind === "file"}>
        <span class="font-sans text-fg-tertiary shrink-0">(one note)</span>
      </Show>
    </span>
  );

  const row = (rule: AccessRule) => (
    <li
      class="border-b border-hairline-3 last:border-b-0"
      data-testid={`agent-access-row-${rule.folderPath}`}
    >
      <Show
        when={!coversNothing(rule)}
        fallback={
          <div class="flex items-center justify-between gap-3 min-h-9">
            {rowName(rule)}
            <span class="flex items-center gap-2 shrink-0">
              <span class="font-sans text-caption text-fg-tertiary">Covers nothing</span>
              <Button
                variant="ghost"
                size="sm"
                class="-mr-3"
                disabled={pending() === rule.folderPath}
                title="It was moved or deleted, so this level no longer applies to anything"
                aria-label={`Remove the level on ${rule.folderPath}`}
                onClick={() => void removeRule(rule)}
              >
                Remove
              </Button>
            </span>
          </div>
        }
      >
        <button
          type="button"
          class="flex items-center justify-between gap-3 w-full min-h-9 px-2 -mx-2 box-content rounded-md border-none bg-transparent cursor-pointer text-left hover:bg-ink-05 transition-colors duration-fast ease-remstow focus-ring"
          aria-label={`Show ${rule.folderPath} in the explorer. ${levelInfo(rule.access).label}.`}
          onClick={() => showInExplorer(rule)}
        >
          {rowName(rule)}
          <span class="font-sans text-caption text-fg-secondary shrink-0">
            {levelInfo(rule.access).label}
          </span>
        </button>
      </Show>
    </li>
  );

  return (
    <SettingsCard
      title="Agent access"
      description={
        <>
          Everything is private until you choose otherwise. A folder's level covers what is inside
          it, unless something inside has its own.
        </>
      }
    >
      <ul class="flex flex-col gap-1.5 list-none pl-0 m-0 max-w-prose">
        <For each={ACCESS_LEVELS}>
          {(level) => (
            <li class="flex items-baseline gap-2.5 font-sans text-caption text-fg-tertiary">
              <span class="relative top-[-1px] shrink-0">
                <AccessIcon kind="folder" level={level.access} class="icon-sm" />
              </span>
              <span>
                <span class="text-fg-secondary">{level.label}:</span> {level.description}
                <Show when={level.access === "trusted" && !trustedAllowed()}>
                  {" "}
                  Needs paid time.
                </Show>
              </span>
            </li>
          )}
        </For>
      </ul>

      <Show when={!trustedAllowed() && rules().some((r) => r.access === "trusted")}>
        <p
          class="m-0 font-sans text-ui text-fg-secondary max-w-prose"
          data-testid="agent-access-lapsed"
        >
          Your paid time has ended, so agents' changes to what you marked trusted come to you for
          review. Add time under Plan and they land straight away again.
        </p>
      </Show>

      <Show
        when={folderRules().length + noteRules().length > 0}
        fallback={
          <p
            class="m-0 font-sans text-ui text-fg-secondary max-w-prose"
            data-testid="agent-access-empty"
          >
            Nothing is shared. Agents can still write to you, and a proposal lands in your review
            queue, but they cannot read any of your notes.
          </p>
        }
      >
        <ul class="flex flex-col list-none pl-0 m-0" data-testid="agent-access-list">
          <For each={folderRules()}>{row}</For>
          <For each={noteRules()}>{row}</For>
        </ul>
      </Show>

      <p class="m-0 font-sans text-caption text-fg-tertiary max-w-prose">
        To change a level, find it in the explorer and right-click it, or press and hold on a touch
        screen. Choosing a row above takes you there. Making something private takes it back out of
        what agents can read. It cannot undo what an agent has already read.
      </p>

      <Show when={error()}>{(msg) => <SettingMessage tone="error">{msg()}</SettingMessage>}</Show>
    </SettingsCard>
  );
}
