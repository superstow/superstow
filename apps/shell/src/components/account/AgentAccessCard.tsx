import { createMemo, createSignal, createUniqueId, For, onMount, Show } from "solid-js";
import { AccessIcon } from "@/components/primitives/AccessIcon";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
import type { FolderSetting, RootProposals } from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { useBillingSummary } from "@/lib/billing/use-billing-summary";
import { ACCESS_LEVELS } from "@/lib/folders/access-levels";
import {
  createFolderSettingsStore,
  createRootProposalsResource,
  enableFolderSettingsOnClient,
  refreshFolderSettings,
} from "@/lib/folders/settings-store";
import { rulesFrom } from "@/lib/folders/sharing";
import { transport } from "@/lib/transport";
import { SettingRow, SettingsCard } from "./SettingsCard";

const ROOT_OPTIONS = [
  { value: "allow", label: "Allow" },
  { value: "block", label: "Block" },
] as const;

/**
 * Settings -> Agent access: what the three levels mean, and where to set them.
 * A level is only ever set in the explorer, and its icons show what each row
 * is at, so this card explains them. The one control here is whether agents may
 * propose new notes where no level is set.
 */
export function AgentAccessCard() {
  const settings = createFolderSettingsStore().resource;
  const billing = useBillingSummary();
  const trustedAllowed = () => mayMarkTrusted(billing());

  onMount(() => enableFolderSettingsOnClient());

  // `.latest`, not `settings()` — a refetch must not suspend the tree under
  // the root <Suspense> (same guardrail as the notes store). A failed refetch
  // keeps what was held: `.latest` throws on an errored resource.
  const held = createMemo<ReadonlyArray<FolderSetting>>(
    (last) => (settings.error ? last : (settings.latest ?? [])),
    [],
  );
  const hasTrusted = () => rulesFrom(held()).some((r) => r.access === "trusted");

  const { resource: stored, saved } = createRootProposalsResource();
  // The choice just made, shown while it is written; then the stored one.
  const [choosing, setChoosing] = createSignal<RootProposals | null>(null);
  const [rootError, setRootError] = createSignal<string | null>(null);
  // Neither, while the stored value is not known: a guess could show Allow over Block.
  const root = (): RootProposals | null =>
    choosing() ?? (stored.error ? null : (stored.latest ?? null));
  const unreadable = () => choosing() === null && !!stored.error;
  async function chooseRoot(value: RootProposals) {
    if (value === root()) return;
    setRootError(null);
    setChoosing(value);
    try {
      await transport.folders.settings.setRootProposals(value);
      // Shown as saved now, not as the read the refresh starts finds it later.
      saved(value);
      refreshFolderSettings();
    } catch (err) {
      setRootError(err instanceof Error ? err.message : "That did not save. Try again.");
    } finally {
      setChoosing(null);
    }
  }
  const rootHelpId = createUniqueId();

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
      <ul class="flex flex-col gap-1.5 list-none pl-0 m-0">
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

      <Show when={!trustedAllowed() && hasTrusted()}>
        <p class="m-0 font-sans text-ui text-fg-secondary" data-testid="agent-access-lapsed">
          Your paid time has ended, so agents' changes to what you marked trusted come to you for
          review. Add time under Plan and they land straight away again.
        </p>
      </Show>

      <div class="flex flex-col gap-1.5">
        <SettingRow label="Root proposals">
          <SegmentedControl
            ariaLabel="Root proposals"
            ariaDescribedBy={rootHelpId}
            value={root()}
            onChange={(v) => void chooseRoot(v)}
            options={ROOT_OPTIONS}
            size="sm"
          />
        </SettingRow>
        <p id={rootHelpId} class="m-0 font-sans text-caption text-fg-tertiary">
          Whether agents may propose new notes outside the folders you share with them: at the top
          level, or in a folder no level covers. Allowed, they come to you for review and stay
          private once you accept them. Agents can never propose new notes in a private folder.
        </p>
        <Show when={unreadable()}>
          <p role="alert" class="m-0 font-sans text-caption text-danger">
            Superstow could not read this setting, so neither choice is shown.
          </p>
        </Show>
        <Show when={rootError()}>
          {(why) => (
            <p role="alert" class="m-0 font-sans text-caption text-danger">
              {why()}
            </p>
          )}
        </Show>
      </div>

      <p class="m-0 font-sans text-caption text-fg-tertiary">
        To set a level, right-click a folder or note in the explorer, or press and hold on a touch
        screen. Making something private takes it back out of what agents can read. It cannot undo
        what an agent has already read.
      </p>
    </SettingsCard>
  );
}
