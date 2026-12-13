import { createMemo, For, onMount, Show } from "solid-js";
import { AccessIcon } from "@/components/primitives/AccessIcon";
import type { Access, FolderSetting, RootProposals } from "@/lib/api/types";
import { mayMarkTrusted, onceTimeOnSale } from "@/lib/billing/plans";
import { useBillingSummary } from "@/lib/billing/use-billing-summary";
import { ACCESS_LEVELS } from "@/lib/folders/access-levels";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import { rulesFrom } from "@/lib/folders/sharing";
import { transport } from "@/lib/transport";
import { RuleSettingChoice } from "./RuleSettingChoice";
import { SettingsCard } from "./SettingsCard";

const ROOT_OPTIONS = [
  { value: "allow", label: "Allow" },
  { value: "block", label: "Block" },
] as const;

/**
 * Settings -> Agent access: what the three levels mean, and where to set them.
 * A level is only ever set in the explorer, and its icons show what each row
 * is at, so this card explains them. Its controls are for where no level is set:
 * the level new notes start at, and whether agents may propose new notes there.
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

  // Shared or Trusted by default needs paid time, as Trusted does. Private can
  // always be chosen, and a level already chosen stays shown once time runs out.
  const defaultOptions = createMemo(() =>
    ACCESS_LEVELS.map((level) => ({
      value: level.access,
      label: level.label,
      disabled: level.access !== "private" && !trustedAllowed(),
    })),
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
          review.{onceTimeOnSale(" Add time under Plan and they land straight away again.")}
        </p>
      </Show>

      <RuleSettingChoice<Access>
        label="Default level for new notes"
        options={defaultOptions()}
        read={() => transport.folders.settings.defaultAccess()}
        write={(v) => transport.folders.settings.setDefaultAccess(v)}
        help={
          <>
            The level a note or folder you make, import, or accept from an agent starts at, where no
            folder above it has a level. Inside one that has, it takes the folder's. This changes
            only what you make from now on, and a note in Unfiled stays private. Shared and Trusted
            need paid time.
          </>
        }
        notice={(stored) => (
          <Show when={stored !== null && stored !== "private" && !trustedAllowed()}>
            <p class="m-0 font-sans text-ui text-fg-secondary" data-testid="default-level-lapsed">
              Your paid time has ended, so new notes are private.
              {onceTimeOnSale(" Add time under Plan and they start at this level again.")}
            </p>
          </Show>
        )}
      />

      <RuleSettingChoice<RootProposals>
        label="Root proposals"
        options={ROOT_OPTIONS}
        read={() => transport.folders.settings.rootProposals()}
        write={(v) => transport.folders.settings.setRootProposals(v)}
        help={
          <>
            Whether agents may propose new notes outside the folders you share with them: at the top
            level, or in a folder no level covers. Allowed, they come to you for review, and once
            you accept one it takes your default level for new notes. Agents can never propose new
            notes in a private folder.
          </>
        }
      />

      <p class="m-0 font-sans text-caption text-fg-tertiary">
        To set a level, right-click a folder or note in the explorer, or press and hold on a touch
        screen. Making something private takes it back out of what agents can read. It cannot undo
        what an agent has already read.
      </p>
    </SettingsCard>
  );
}
