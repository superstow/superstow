import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { ShareFolderDialog } from "@/components/chrome/ShareFolderDialog";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Select } from "@/components/primitives/Select";
import type { RuleKind } from "@/lib/api/types";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
  refreshFolderSettings,
} from "@/lib/folders/settings-store";
import {
  isAgentReadable,
  needsShareConfirmation,
  rulesFrom,
  writeToStopSharing,
} from "@/lib/folders/sharing";
import { isUnderPath } from "@/lib/notes/paths";
import { createNotesStore } from "@/lib/notes/store";
import { folderPaths } from "@/lib/notes/tree";
import { ApiErrorResponse, transport } from "@/lib/transport";

/**
 * Settings → Shared with agents.
 *
 * The audit surface. The explorer is where a folder gets shared, one
 * right-click at a time, and after a few of those the only way to answer "what
 * can agents see?" is to walk the tree and remember. This is the answer in one
 * place.
 *
 * It lists the decisions, not the consequences: what was explicitly shared, and
 * what was explicitly held back inside it. Subfolders are covered by the same
 * decisions and listing every one of them would bury the three lines that
 * actually matter.
 *
 * Folders and single notes are listed separately. They read identically as
 * paths, and a user scanning this list to answer "what can agents see" needs to
 * know whether a line means one note or a whole subtree -- the difference
 * between the two is the entire reason per-note sharing exists.
 */
export function SharedFoldersCard() {
  const store = createNotesStore();
  const settings = createFolderSettingsStore().resource;
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal<string | null>(null);
  const [toAdd, setToAdd] = createSignal("");
  const [confirm, setConfirm] = createSignal<{ folderPath: string; noteCount: number } | null>(
    null,
  );

  onMount(() => enableFolderSettingsOnClient());

  /** Live notes that sit under a folder prefix, for the large-share warning. */
  const countUnder = (folderPath: string) =>
    store.liveNotes().filter((n) => isUnderPath(n.path, folderPath)).length;

  // `.latest`, not `settings()` — a refetch must not suspend the tree under
  // the root <Suspense> (same guardrail as the notes store).
  const rules = createMemo(() => rulesFrom(settings.latest ?? []));

  /** Rule keys matching an opinion and a kind, alphabetical. */
  const keysWhere = (readable: boolean, kind: RuleKind) =>
    rules()
      .filter((r) => r.agentReadable === readable && r.kind === kind)
      .map((r) => r.folderPath)
      .sort((a, b) => a.localeCompare(b));

  const shared = createMemo<ReadonlyArray<string>>(() => keysWhere(true, "folder"));
  const sharedNotes = createMemo<ReadonlyArray<string>>(() => keysWhere(true, "file"));
  const withheld = createMemo<ReadonlyArray<string>>(() => keysWhere(false, "folder"));
  const withheldNotes = createMemo<ReadonlyArray<string>>(() => keysWhere(false, "file"));

  // Folders agents cannot currently read — the options for the add control.
  const shareable = createMemo<ReadonlyArray<string>>(() =>
    [...new Set(folderPaths(store.liveNotes()))]
      .filter((p) => !isAgentReadable(p, rules()))
      .sort((a, b) => a.localeCompare(b)),
  );

  async function write(key: string, value: boolean | null, kind: RuleKind = "folder") {
    setError(null);
    setPending(key);
    try {
      await transport.folders.settings.setAgentReadable(key, value, kind);
      // Every mounted surface (explorer badges, the trust card, the pairing
      // flow) refetches with this one bump — never a stale view of sharing.
      refreshFolderSettings();
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse ? err.message : "Couldn't update what agents can read.",
      );
    } finally {
      setPending(null);
    }
  }

  async function addShared() {
    const path = toAdd();
    // Only share a real, currently-unreadable folder. The select is the
    // affordance; this is the guard against a tampered value.
    if (!path || !shareable().includes(path)) return;
    setToAdd("");
    // A large first push is a choice wherever it is made, not only in the
    // explorer. A warning on one of three paths is one a user can walk around
    // without knowing it existed.
    const noteCount = countUnder(path);
    if (needsShareConfirmation(noteCount)) {
      setConfirm({ folderPath: path, noteCount });
      return;
    }
    await write(path, true);
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Shared with agents</span>}>
      <p class="font-sans text-caption text-fg-tertiary mb-5 max-w-prose">
        Agents you have paired can read the folders listed here, and their subfolders. Everything
        else is not sent to them at all, rather than filtered out of what they ask for. Nothing is
        shared until you say so.
      </p>

      <Show
        when={shared().length > 0}
        fallback={
          <p class="font-sans text-caption text-fg-tertiary mb-4">
            Nothing is shared. Agents can still write to you — a proposal lands in your review queue
            — but they cannot read any of your notes. Right-click a folder in the explorer and
            choose <span class="text-fg-secondary">Share with agents</span>, or add one below.
          </p>
        }
      >
        <ul class="flex flex-col gap-1 list-none pl-0 m-0 mb-4">
          <For each={shared()}>
            {(path) => (
              <li class="flex items-center justify-between gap-4 py-2 border-b border-hairline-3 last:border-b-0">
                <span class="font-mono text-ui text-fg-secondary truncate">{path}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pending() === path}
                  onClick={() => void write(path, writeToStopSharing(path, rules()))}
                >
                  Stop sharing
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={sharedNotes().length > 0}>
        <p class="font-sans text-caption text-fg-tertiary mb-2">Single notes shared with agents:</p>
        <ul class="flex flex-col gap-1 list-none pl-0 m-0 mb-4">
          <For each={sharedNotes()}>
            {(path) => (
              <li class="flex items-center justify-between gap-4 py-2 border-b border-hairline-3 last:border-b-0">
                <span class="font-mono text-ui text-fg-secondary truncate">{path}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pending() === path}
                  onClick={() =>
                    void write(path, writeToStopSharing(path, rules(), "file"), "file")
                  }
                >
                  Stop sharing
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={withheld().length + withheldNotes().length > 0}>
        <p class="font-sans text-caption text-fg-tertiary mb-2">
          Held back from agents, inside a shared folder:
        </p>
        <ul class="flex flex-col gap-1 list-none pl-0 m-0 mb-4">
          <For each={withheld()}>
            {(path) => (
              <li class="flex items-center justify-between gap-4 py-2 border-b border-hairline-3 last:border-b-0">
                <span class="font-mono text-ui text-fg-tertiary truncate">{path}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pending() === path}
                  onClick={() => void write(path, null)}
                >
                  Stop holding back
                </Button>
              </li>
            )}
          </For>
          <For each={withheldNotes()}>
            {(path) => (
              <li class="flex items-center justify-between gap-4 py-2 border-b border-hairline-3 last:border-b-0">
                <span class="font-mono text-ui text-fg-tertiary truncate">
                  {path} <span class="font-sans">(one note)</span>
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pending() === path}
                  onClick={() => void write(path, null, "file")}
                >
                  Stop holding back
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={shareable().length > 0}>
        <div class="flex items-center gap-2">
          <Select
            data-testid="shared-folders-add"
            value={toAdd()}
            onChange={setToAdd}
            aria-label="Folder to share with agents"
            class="flex-1 font-mono text-ui"
            options={[
              { value: "", label: "Add a folder…" },
              ...shareable().map((p) => ({ value: p, label: p })),
            ]}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={toAdd() === "" || pending() !== null}
            onClick={() => void addShared()}
          >
            Share
          </Button>
        </div>
      </Show>

      <p class="font-sans text-caption text-fg-tertiary mt-5 max-w-prose">
        Stopping sharing takes something back out of what agents can read. It cannot undo what an
        agent has already read. Single notes are shared from the explorer: right-click a note and
        choose <span class="text-fg-secondary">Share this note with agents</span>.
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
            onCancel={() => setConfirm(null)}
            onConfirm={() => {
              const path = c().folderPath;
              setConfirm(null);
              void write(path, true);
            }}
          />
        )}
      </Show>
    </Card>
  );
}
