import { createMemo, createResource, createSignal, For, onMount, Show } from "solid-js";
import { ShareFolderDialog } from "@/components/chrome/ShareFolderDialog";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { ModalBody, ModalFooter } from "@/components/primitives/Modal";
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
import { validatePath } from "@/lib/notes/validate";
import { ApiErrorResponse, transport } from "@/lib/transport";

type Props = {
  /** Continue to minting the pairing, whatever was or was not shared. */
  onContinue: () => void;
  onCancel: () => void;
  /** The mint the previous Continue started is in flight. */
  minting?: boolean;
};

/**
 * The moment opt-in sharing is explained, inside the flow that enables agents.
 *
 * Opt-in was chosen because its failure mode is recoverable: forgetting to
 * share means an agent could not help, which is noticed immediately and fixed
 * in a click, where forgetting to mark something private means it left the
 * machine and may never be noticed. The cost of that choice is that agents do
 * nothing useful until the user shares something, so a model with no moment
 * that explains it is a feature nobody finds. This is that moment, and it is
 * why it lives here rather than at first launch: pairing an agent is already a
 * deliberate act, while first launch is meant to stay frictionless.
 *
 * Skipping is a first-class outcome, not a nag to dismiss. Someone who wants to
 * try the app before deciding should be able to finish, and an agent that can
 * read nothing is still useful: it can propose into the review queue.
 */
export function PairingSharingStep(props: Props) {
  const store = createNotesStore();
  const settings = createFolderSettingsStore().resource;
  const [dirs, { refetch: refetchDirs }] = createResource(() => transport.folders.dirs.list());
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [newFolder, setNewFolder] = createSignal("");
  const [confirm, setConfirm] = createSignal<{ folderPath: string; noteCount: number } | null>(
    null,
  );

  onMount(() => enableFolderSettingsOnClient());

  /** Live notes under a folder prefix, for the large-share warning. */
  const countUnder = (folderPath: string) =>
    store.liveNotes().filter((n) => isUnderPath(n.path, folderPath)).length;

  // `.latest`, not `settings()` — a refetch must not suspend the tree under
  // the root <Suspense> (same guardrail as the notes store).
  const rules = createMemo(() => rulesFrom(settings.latest ?? []));

  /** Every folder that exists, whether or not it holds notes. */
  const allFolders = createMemo<ReadonlyArray<string>>(() =>
    [
      ...new Set([
        ...folderPaths(store.liveNotes()),
        ...(dirs() ?? []).filter((d) => d.deleted_at === null).map((d) => d.folder_path),
      ]),
    ].sort((a, b) => a.localeCompare(b)),
  );

  const sharedCount = createMemo(
    () => allFolders().filter((p) => isAgentReadable(p, rules())).length,
  );

  async function toggle(folderPath: string, share: boolean) {
    setBusy(true);
    setError(null);
    try {
      // Clearing an opinion is not the same as withholding, and only one of
      // them actually stops sharing. A folder readable through an ancestor needs
      // an explicit withhold; clearing there leaves it shared and the checkbox
      // silently re-checks itself. Same rule the explorer uses, same helper.
      await transport.folders.settings.setAgentReadable(
        folderPath,
        share ? true : writeToStopSharing(folderPath, rules()),
      );
      refreshFolderSettings();
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse ? err.message : "Couldn't update what agents can read.",
      );
    } finally {
      setBusy(false);
    }
  }

  /**
   * Create a folder here rather than sending the user away to make one.
   *
   * The common shape of this decision is "agents may write here and nowhere
   * else", and that folder usually does not exist yet. Making them leave the
   * flow to create it is how a good default turns into a skipped step.
   */
  async function createAndShare() {
    const path = newFolder().trim();
    if (!path) return;
    const problems = validatePath(path);
    if (problems.length > 0) {
      setError(problems[0]?.reason ?? "That folder name is not valid.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await transport.folders.dirs.create(path);
      await transport.folders.settings.setAgentReadable(path, true);
      setNewFolder("");
      await refetchDirs();
      refreshFolderSettings();
    } catch (err) {
      err instanceof ApiErrorResponse
        ? setError(err.message)
        : setError("Couldn't create that folder.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <ModalBody>
        <p class="font-sans text-caption text-fg-secondary">
          Agents can read the folders you share here, and their subfolders. Everything else is not
          sent to them at all, rather than filtered out of what they ask for.
        </p>
        <p class="font-sans text-caption text-fg-secondary">
          You can share nothing and still pair. An agent that cannot read anything can still write
          to you: what it proposes lands in your review queue.
        </p>

        <Show
          when={allFolders().length > 0}
          fallback={
            <p class="font-sans text-caption text-fg-tertiary">
              You have no folders yet. Make one below if you want a place for agents to work.
            </p>
          }
        >
          <ul
            class="flex flex-col gap-0.5 list-none pl-0 m-0 max-h-56 overflow-y-auto"
            aria-label="Folders agents may read"
          >
            <For each={allFolders()}>
              {(path) => {
                const shared = () => isAgentReadable(path, rules());
                return (
                  <li class="flex items-center gap-2 py-1">
                    <input
                      type="checkbox"
                      id={`share-${path}`}
                      checked={shared()}
                      disabled={busy()}
                      onChange={(e) => {
                        if (!e.currentTarget.checked) {
                          void toggle(path, false);
                          return;
                        }
                        const noteCount = countUnder(path);
                        if (needsShareConfirmation(noteCount)) {
                          // Put the box back until the choice is actually made,
                          // so the interface never shows a folder as shared
                          // before it is.
                          e.currentTarget.checked = false;
                          setConfirm({ folderPath: path, noteCount });
                          return;
                        }
                        void toggle(path, true);
                      }}
                    />
                    <label
                      for={`share-${path}`}
                      class="font-mono text-ui text-fg-secondary truncate cursor-pointer"
                    >
                      {path}
                    </label>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>

        <div class="flex items-end gap-2">
          <div class="flex flex-col gap-1 flex-1">
            <label for="new-agent-folder" class="eyebrow-label">
              Or make a folder for agents
            </label>
            <Input
              id="new-agent-folder"
              type="text"
              placeholder="e.g. agent-inbox"
              value={newFolder()}
              onInput={(e) => setNewFolder((e.currentTarget as HTMLInputElement).value)}
              autocomplete="off"
            />
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={busy() || newFolder().trim() === ""}
            onClick={() => void createAndShare()}
          >
            Create and share
          </Button>
        </div>

        <Show when={error()}>
          {(msg) => (
            <p role="alert" class="font-sans text-caption text-danger">
              {msg()}
            </p>
          )}
        </Show>

        <p class="font-sans text-caption text-fg-tertiary" data-testid="sharing-summary">
          {sharedCount() === 0
            ? "Nothing shared. Agents will not be able to read any of your notes."
            : sharedCount() === 1
              ? "1 folder shared. You can change this any time in Settings."
              : `${sharedCount()} folders shared. You can change this any time in Settings.`}
        </p>
      </ModalBody>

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
              void toggle(path, true);
            }}
          />
        )}
      </Show>

      <ModalFooter>
        <Button variant="ghost" size="sm" disabled={busy()} onClick={props.onCancel}>
          Cancel
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={busy() || props.minting === true}
          onClick={props.onContinue}
        >
          {sharedCount() === 0 ? "Continue without sharing" : "Continue"}
        </Button>
      </ModalFooter>
    </>
  );
}
