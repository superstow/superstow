import { Show } from "solid-js";

type Props = {
  /** Vault-id suffix, e.g. "…2F2C". */
  accountSuffix: string;
  /** Live note count. */
  noteCount: number;
  /** Trash-mode toggle (the bin lives here, not the header). */
  trashActive?: boolean;
  onTrash?: () => void;
  onSettings?: () => void;
  onLockVault?: () => void;
};

/**
 * The instrument status line — pinned to the bottom edge of the explorer
 * drawer. Navigation (Trash, Settings, Lock vault) sits above; a quiet readout
 * sits at the very bottom edge: a lock glyph (the encryption posture, claim in
 * its tooltip) plus the account suffix and note count. Mono, tabular figures.
 *
 * The lock's tooltip carries the canonical claim ("end-to-end encrypted — the
 * server holds only ciphertext"); the sign-in cue states it in full. Claims
 * stay within what the encryption model supports (server holds ciphertext; the
 * key is on-device, memory-only). Live sync/save state is shown by the editor's
 * own status, so it isn't duplicated here.
 *
 * "Lock vault", not "Sign out": there is no account and no server session to
 * sign out of. The control drops the key from memory and returns to the unlock
 * screen — the same thing the idle timer does, on demand. It uses the squared
 * lock glyph so it reads as an action, distinct from the round status lock in
 * the readout below, which reports encryption posture rather than doing
 * anything.
 *
 * It is absent, not disabled, on a vault whose only door is the OS keyring.
 * There the next click re-opens it with no secret asked, so the control would
 * undo itself and the word "lock" would be promising a barrier that is not
 * there. Disabling it would raise the same question without answering it; the
 * answer is a passphrase, which is a decision made elsewhere.
 */
export function InstrumentStatusLine(props: Props) {
  const navItem =
    "inline-flex items-center gap-2 py-[7px] px-[10px] rounded-sm bg-transparent border-none font-sans text-[12.5px] cursor-pointer transition-colors duration-fast ease-remstow hover:bg-ink-04 hover:text-fg focus-ring";

  return (
    <div class="mt-auto">
      {/* Quiet labelled controls above the readout. Trash sits on its own row
          (it's a view toggle); the two account controls share the row below. */}
      <nav class="flex flex-col gap-1 px-3 pt-2">
        <Show when={props.onTrash}>
          <button
            type="button"
            class={navItem}
            classList={{
              "text-fg bg-ink-06": props.trashActive,
              "text-fg-tertiary": !props.trashActive,
            }}
            aria-pressed={props.trashActive}
            onClick={props.onTrash}
            data-testid="trash-toggle"
          >
            <span class="i-iconoir-trash icon-sm shrink-0" aria-hidden="true" />
            Trash
          </button>
        </Show>
        <div class="flex items-center gap-1">
          <button type="button" class={`${navItem} text-fg-tertiary`} onClick={props.onSettings}>
            <span class="i-iconoir-settings icon-sm shrink-0" aria-hidden="true" />
            Settings
          </button>
          <Show when={props.onLockVault}>
            <button
              type="button"
              class={`${navItem} text-fg-tertiary`}
              onClick={props.onLockVault}
              title="Forget the key and return to the unlock screen"
              data-testid="lock-vault"
            >
              <span class="i-iconoir-lock-square icon-sm shrink-0" aria-hidden="true" />
              Lock vault
            </button>
          </Show>
        </div>
      </nav>

      {/* Encryption readout — the bottom edge. Just the lock (tooltip carries
          the claim); live sync/save state lives in the editor's status, so it
          isn't duplicated here. */}
      <div class="border-t border-hairline-3 px-4 pt-[10px] pb-3 font-mono text-[11px] tabular-nums">
        <div class="flex items-center gap-1.5 text-fg-tertiary">
          <span
            role="img"
            class="i-iconoir-lock icon-xs shrink-0 text-fg-secondary"
            title="end-to-end encrypted — the server holds only ciphertext"
            aria-label="end-to-end encrypted"
          />
          <span>{props.accountSuffix}</span>
          <span aria-hidden="true">·</span>
          <span>
            {props.noteCount} {props.noteCount === 1 ? "note" : "notes"}
          </span>
        </div>
      </div>
    </div>
  );
}
