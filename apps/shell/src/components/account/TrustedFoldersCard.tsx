import { createMemo, createSignal, For, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Select } from "@/components/primitives/Select";
import type { RuleKind } from "@/lib/api/types";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
  refreshFolderSettings,
} from "@/lib/folders/settings-store";
import { isAgentReadable, rulesFrom } from "@/lib/folders/sharing";
import { createNotesStore } from "@/lib/notes/store";
import { folderPaths } from "@/lib/notes/tree";
import { ApiErrorResponse, transport } from "@/lib/transport";

/**
 * Settings → Trusted folders.
 *
 * Marking a folder trusted opts it into the review-queue bypass: an MCP
 * agent's proposal targeting that folder is auto-accepted instead of landing
 * in the pending queue — for the "endless stream from the AI" workflow.
 * Off by default; every other folder keeps the normal review-everything
 * behaviour. Auto-accepted writes still appear (and are undoable) in History.
 *
 * Presentation: a curated list of what the user has trusted (with an add
 * control), not a toggle against every folder. The primary way in is the
 * explorer's "Trust this folder" right-click action.
 *
 * Single notes can be trusted too, and they are listed apart from the folders.
 * A path alone does not say whether the bypass covers one note or a whole
 * subtree, and that is exactly the question this card exists to answer.
 */
export function TrustedFoldersCard() {
  const store = createNotesStore();
  const settings = createFolderSettingsStore().resource;
  const [error, setError] = createSignal<string | null>(null);
  const [pending, setPending] = createSignal<string | null>(null);
  const [toAdd, setToAdd] = createSignal("");

  onMount(() => enableFolderSettingsOnClient());

  // The folders the user has trusted, sorted. Unsharing takes precedence:
  // a leftover auto_accept on a folder agents cannot see is not listed.
  // `.latest`, not `settings()` — a refetch must not suspend the tree under
  // the root <Suspense> (same guardrail as the notes store).
  const trustedOfKind = (kind: RuleKind) => {
    const rows = settings.latest ?? [];
    const rules = rulesFrom(rows);
    return rows
      .filter((s) => s.kind === kind && s.auto_accept && isAgentReadable(s.folder_path, rules))
      .map((s) => s.folder_path)
      .sort((a, b) => a.localeCompare(b));
  };
  const trusted = createMemo<ReadonlyArray<string>>(() => trustedOfKind("folder"));
  const trustedNotes = createMemo<ReadonlyArray<string>>(() => trustedOfKind("file"));

  // Existing folders not yet trusted — the options for the add control.
  const untrusted = createMemo<ReadonlyArray<string>>(() => {
    const trustedSet = new Set(trusted());
    const rules = rulesFrom(settings.latest ?? []);
    return (
      [...new Set(folderPaths(store.liveNotes()))]
        .filter((p) => !trustedSet.has(p))
        // Offering an unshared folder here would put a refusal behind the only
        // control on the card.
        .filter((p) => isAgentReadable(p, rules))
        .sort((a, b) => a.localeCompare(b))
    );
  });

  async function setTrust(key: string, next: boolean, kind: RuleKind = "folder") {
    setError(null);
    setPending(key);
    try {
      if (next) await transport.folders.settings.upsert(key, true, kind);
      else await transport.folders.settings.delete(key);
      // The explorer's trust badges (and every other surface) refetch with
      // this bump — trust made here is visible there instantly.
      refreshFolderSettings();
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse ? err.message : "Couldn't update the trust setting.",
      );
    } finally {
      setPending(null);
    }
  }

  async function addTrusted() {
    const path = toAdd();
    // Only trust a real, currently-untrusted folder (the select is the UI
    // affordance; this is the guard against a tampered value).
    if (!path || !untrusted().includes(path)) return;
    setToAdd("");
    await setTrust(path, true);
  }

  return (
    <Card elevation="flat" header={<span class="eyebrow-label">Trusted folders</span>}>
      <p class="font-sans text-caption text-fg-tertiary mb-5 max-w-prose">
        Proposals from an agent that target a trusted folder are accepted automatically, without
        landing in your review queue — useful for a folder you want an agent to write into freely.
        Every other folder still routes through review. Auto-accepted writes appear in{" "}
        <span class="text-fg-secondary">History</span>, where you can undo them. Deletes are never
        auto-accepted. A folder has to be shared with agents before it can be trusted: an agent that
        cannot read a folder cannot propose into it either. Unsharing a folder removes it from this
        list.
      </p>

      <Show
        when={trusted().length > 0}
        fallback={
          <p class="font-sans text-caption text-fg-tertiary mb-4">
            No trusted folders. Right-click a folder in the explorer and choose{" "}
            <span class="text-fg-secondary">Trust this folder</span>, or add one below.
          </p>
        }
      >
        <ul class="flex flex-col gap-1 list-none pl-0 m-0 mb-4">
          <For each={trusted()}>
            {(path) => (
              <li class="flex items-center justify-between gap-4 py-2 border-b border-hairline-3 last:border-b-0">
                <span class="font-mono text-ui text-fg-secondary truncate">{path}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pending() === path}
                  onClick={() => void setTrust(path, false)}
                >
                  Untrust
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={trustedNotes().length > 0}>
        <p class="font-sans text-caption text-fg-tertiary mb-2">Single notes you have trusted:</p>
        <ul class="flex flex-col gap-1 list-none pl-0 m-0 mb-4">
          <For each={trustedNotes()}>
            {(path) => (
              <li class="flex items-center justify-between gap-4 py-2 border-b border-hairline-3 last:border-b-0">
                <span class="font-mono text-ui text-fg-secondary truncate">{path}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pending() === path}
                  onClick={() => void setTrust(path, false, "file")}
                >
                  Untrust
                </Button>
              </li>
            )}
          </For>
        </ul>
      </Show>

      <Show when={untrusted().length > 0}>
        <div class="flex items-center gap-2">
          <Select
            data-testid="trusted-folders-add"
            value={toAdd()}
            onChange={setToAdd}
            aria-label="Folder to trust"
            class="flex-1 font-mono text-ui"
            options={[
              { value: "", label: "Add a folder…" },
              ...untrusted().map((p) => ({ value: p, label: p })),
            ]}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={toAdd() === "" || pending() !== null}
            onClick={() => void addTrusted()}
          >
            Add
          </Button>
        </div>
      </Show>

      <Show when={error()}>
        {(msg) => (
          <p role="alert" class="font-sans text-caption text-danger pt-3">
            {msg()}
          </p>
        )}
      </Show>
    </Card>
  );
}
