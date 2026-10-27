import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { ShareFolderDialog } from "@/components/chrome/ShareFolderDialog";
import { AccessIcon, iconKind } from "@/components/primitives/AccessIcon";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Select } from "@/components/primitives/Select";
import type { Access, RuleKind } from "@/lib/api/types";
import { ACCESS_LEVELS } from "@/lib/folders/access-levels";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
  refreshFolderSettings,
} from "@/lib/folders/settings-store";
import {
  type AccessRule,
  mayRead,
  needsShareConfirmation,
  parentLevelOf,
  resolveAccess,
  rulesFrom,
} from "@/lib/folders/sharing";
import { isUnderPath } from "@/lib/notes/paths";
import { createNotesStore } from "@/lib/notes/store";
import { folderPaths } from "@/lib/notes/tree";
import { ApiErrorResponse, transport } from "@/lib/transport";

const LEVEL_OPTIONS = ACCESS_LEVELS.map((l) => ({ value: l.access, label: l.label }));

const isAccess = (v: string): v is Access => ACCESS_LEVELS.some((l) => l.access === v);

/**
 * Settings → Agent access.
 *
 * The audit surface. The explorer is where a level gets set, one right-click
 * at a time, and after a few of those the only way to answer "what can agents
 * see, and where do their changes land?" is to walk the tree and remember.
 * This is the answer in one place.
 *
 * It lists the decisions, not the consequences: every folder and note with a
 * level of its own, folders first. Everything beneath a folder follows it
 * unless it has its own line here, so listing every subfolder would bury the
 * few lines that matter.
 */
export function AgentAccessCard() {
  const store = createNotesStore();
  const settings = createFolderSettingsStore().resource;
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal<string | null>(null);
  const [toAdd, setToAdd] = createSignal("");
  const [addLevel, setAddLevel] = createSignal<Access>("shared");
  const [confirm, setConfirm] = createSignal<{
    folderPath: string;
    noteCount: number;
    level: "shared" | "trusted";
    /** Confirming clears the rule (it inherits the level) instead. */
    inherit?: boolean;
  } | null>(null);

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

  // Folders with no level of their own: the options for the add control.
  const addable = createMemo<ReadonlyArray<string>>(() => {
    const own = new Set(folderRules().map((r) => r.folderPath));
    return [...new Set(folderPaths(store.liveNotes()))]
      .filter((p) => !own.has(p))
      .sort((a, b) => a.localeCompare(b));
  });

  /** Live notes under a folder, for the large-share confirmation. */
  const countUnder = (folderPath: string) =>
    store.liveNotes().filter((n) => isUnderPath(n.path, folderPath)).length;

  async function write(key: string, access: Access | null, kind: RuleKind) {
    setError(null);
    setPending(key);
    try {
      await transport.folders.settings.set(key, access, kind);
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

  /** Set a folder's level, or clear it with `null`, asking first when that
   *  opens a large folder. Inheriting is a level too: the parent's. */
  function setFolder(path: string, access: Access | null) {
    const next = access ?? parentLevelOf(path, rules(), "folder");
    const opening = next !== "private" && !mayRead(resolveAccess(path, rules()));
    const noteCount = countUnder(path);
    if (opening && needsShareConfirmation(noteCount)) {
      setConfirm({ folderPath: path, noteCount, level: next, inherit: access === null });
      return;
    }
    void write(path, access, "folder");
  }

  function addFolder() {
    const path = toAdd();
    // Only a real folder without a level of its own. The select is the
    // affordance; this is the guard against a tampered value.
    if (!path || !addable().includes(path)) return;
    setToAdd("");
    setFolder(path, addLevel());
  }

  const row = (rule: AccessRule) => (
    <li class="flex items-center justify-between gap-3 py-2 border-b border-hairline-3 last:border-b-0">
      <span class="flex items-center gap-2.5 font-mono text-ui text-fg-secondary truncate min-w-0">
        <AccessIcon kind={iconKind(rule.kind)} level={rule.access} class="icon-sm" />
        {rule.folderPath}
        <Show when={rule.kind === "file"}>
          <span class="font-sans text-fg-tertiary"> (one note)</span>
        </Show>
      </span>
      <span class="flex items-center gap-2 shrink-0">
        <Select
          data-testid={`agent-access-level-${rule.folderPath}`}
          value={rule.access}
          aria-label={`Agent access for ${rule.folderPath}`}
          options={LEVEL_OPTIONS}
          onChange={(v) => {
            if (!isAccess(v) || v === rule.access) return;
            if (rule.kind === "folder") setFolder(rule.folderPath, v);
            else void write(rule.folderPath, v, "file");
          }}
        />
        <Button
          variant="ghost"
          size="sm"
          disabled={pending() === rule.folderPath}
          title="Drop this setting; it follows its parent again"
          onClick={() =>
            rule.kind === "folder"
              ? setFolder(rule.folderPath, null)
              : void write(rule.folderPath, null, "file")
          }
        >
          Inherit
        </Button>
      </span>
    </li>
  );

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Agent access</span>}>
      <ul class="flex flex-col gap-1 list-none pl-0 m-0 mb-5 max-w-prose">
        <For each={ACCESS_LEVELS}>
          {(level) => (
            <li class="flex items-baseline gap-2.5 font-sans text-caption text-fg-tertiary">
              <span class="relative top-[-1px]">
                <AccessIcon kind="folder" level={level.access} class="icon-sm" />
              </span>
              <span>
                <span class="text-fg-secondary">{level.label}:</span> {level.description}
              </span>
            </li>
          )}
        </For>
      </ul>
      <p class="font-sans text-caption text-fg-tertiary mb-4 max-w-prose">
        Everything is private until you choose otherwise. A folder's level covers what is inside it,
        unless something inside has its own.
      </p>

      <Show
        when={folderRules().length + noteRules().length > 0}
        fallback={
          <p class="font-sans text-caption text-fg-tertiary mb-4" data-testid="agent-access-empty">
            Nothing is shared. Agents can still write to you, and a proposal lands in your review
            queue, but they cannot read any of your notes.
          </p>
        }
      >
        <ul class="flex flex-col gap-1 list-none pl-0 m-0 mb-4" data-testid="agent-access-list">
          <For each={folderRules()}>{row}</For>
          <For each={noteRules()}>{row}</For>
        </ul>
      </Show>

      <Show when={addable().length > 0}>
        <div class="flex items-center gap-2">
          <Select
            data-testid="agent-access-add"
            value={toAdd()}
            onChange={setToAdd}
            aria-label="Folder to set a level on"
            class="flex-1 font-mono text-ui"
            options={[
              { value: "", label: "Add a folder…" },
              ...addable().map((p) => ({ value: p, label: p })),
            ]}
          />
          <Select
            data-testid="agent-access-add-level"
            value={addLevel()}
            onChange={(v) => {
              if (isAccess(v)) setAddLevel(v);
            }}
            aria-label="Level for the new folder"
            options={LEVEL_OPTIONS}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={toAdd() === "" || pending() !== null}
            onClick={addFolder}
          >
            Add
          </Button>
        </div>
      </Show>

      <p class="font-sans text-caption text-fg-tertiary mt-5 max-w-prose">
        Making something private takes it back out of what agents can read. It cannot undo what an
        agent has already read. Single notes get their own level from the explorer: right-click a
        note and choose <span class="text-fg-secondary">Agent access</span>.
      </p>

      <Show when={error()}>
        {(msg) => (
          <p role="alert" class="font-sans text-caption text-danger pt-3">
            {msg()}
          </p>
        )}
      </Show>

      <Show when={confirm()}>
        {(c) => (
          <ShareFolderDialog
            open
            folderPath={c().folderPath}
            noteCount={c().noteCount}
            level={c().level}
            onCancel={() => setConfirm(null)}
            onConfirm={() => {
              const { folderPath, level, inherit } = c();
              setConfirm(null);
              void write(folderPath, inherit ? null : level, "folder");
            }}
          />
        )}
      </Show>
    </Card>
  );
}
