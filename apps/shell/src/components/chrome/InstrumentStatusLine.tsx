import { Show } from "solid-js";
import type { StorageReadout } from "@/lib/billing/storage-readout";

type Props = {
  /** Storage against the plan; absent where there is no hosted plan. */
  storage?: StorageReadout;
  /** Opens Settings at the plan. */
  onStorage?: () => void;
  /** Trash-mode toggle (the bin lives here, not the header). */
  trashActive?: boolean;
  onTrash?: () => void;
  onSettings?: () => void;
  onLockVault?: () => void;
};

/**
 * The explorer footer: one row pinned to the bottom edge. Storage on the
 * left, as a one-line figure over a thin meter that links to the plan;
 * icon buttons for Trash, Settings and Lock vault on the right, each named
 * by its tooltip and aria-label.
 *
 * The figure never wraps. Near the limit it turns to the warning colour,
 * and when a bigger plan exists a small up-arrow follows it; hovering or
 * focusing the figure swaps it for what a click does ("Upgrade plan" or
 * "Plan and storage"), on the same line. No banner, no nagging.
 *
 * "Lock vault", not "Sign out": there is no account and no server session to
 * sign out of. The control drops the key from memory and returns to the unlock
 * screen, the same thing the idle timer does, on demand.
 *
 * It is absent, not disabled, on a vault whose only door is the OS keyring.
 * There the next click re-opens it with no secret asked, so the control would
 * undo itself and the word "lock" would be promising a barrier that is not
 * there.
 */
export function InstrumentStatusLine(props: Props) {
  const iconButton =
    "inline-flex items-center justify-center w-7 h-7 shrink-0 rounded-md bg-transparent border-none cursor-pointer transition-colors duration-fast ease-remstow hover:bg-ink-06 hover:text-fg focus-ring";

  return (
    <div class="mt-auto flex items-center gap-0.5 border-t border-hairline-3 pl-4 pr-2 pt-2 pb-2.5">
      <Show when={props.storage} fallback={<span class="flex-1" />}>
        {(s) => (
          <button
            type="button"
            class="group flex-1 min-w-0 flex flex-col gap-1.5 py-1 pr-2 bg-transparent border-none text-left cursor-pointer rounded-sm focus-ring"
            onClick={props.onStorage}
            title={s().label}
            aria-label={s().label}
            data-testid="storage-readout"
          >
            <span
              class="flex items-center gap-1 h-3.5 overflow-hidden whitespace-nowrap font-mono text-[11px] tabular-nums"
              classList={{ "text-warning": s().near, "text-fg-tertiary": !s().near }}
            >
              <span class="group-hover:hidden group-focus-visible:hidden">{s().figure}</span>
              <span
                class="hidden group-hover:inline group-focus-visible:inline"
                classList={{ "text-fg-secondary": !s().near }}
              >
                {s().action}
              </span>
              <Show when={s().canUpgrade}>
                <span class="i-iconoir-arrow-up-circle icon-xs" aria-hidden="true" />
              </Show>
            </span>
            <Show when={s().fraction !== null}>
              <span class="block h-[2px] w-full bg-ink-08" aria-hidden="true">
                <span
                  class="block h-full transition-[width] duration-slow ease-remstow"
                  classList={{ "bg-warning": s().near, "bg-accent-ink": !s().near }}
                  style={{ width: `${((s().fraction ?? 0) * 100).toFixed(1)}%` }}
                />
              </span>
            </Show>
          </button>
        )}
      </Show>

      <Show when={props.onTrash}>
        <button
          type="button"
          class={iconButton}
          classList={{
            "text-accent-ink bg-accent-soft": props.trashActive,
            "text-fg-tertiary": !props.trashActive,
          }}
          aria-pressed={props.trashActive}
          aria-label="Trash"
          title="Trash"
          onClick={props.onTrash}
          data-testid="trash-toggle"
        >
          <span class="i-iconoir-trash icon-md" aria-hidden="true" />
        </button>
      </Show>
      <button
        type="button"
        class={`${iconButton} text-fg-tertiary`}
        aria-label="Settings"
        title="Settings"
        onClick={props.onSettings}
      >
        <span class="i-iconoir-settings icon-md" aria-hidden="true" />
      </button>
      <Show when={props.onLockVault}>
        <button
          type="button"
          class={`${iconButton} text-fg-tertiary`}
          aria-label="Lock vault"
          title="Lock vault: forget the key and return to the unlock screen"
          onClick={props.onLockVault}
          data-testid="lock-vault"
        >
          <span class="i-iconoir-lock-square icon-md" aria-hidden="true" />
        </button>
      </Show>
    </div>
  );
}
