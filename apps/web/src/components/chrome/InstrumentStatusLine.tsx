import { createMemo, Show } from "solid-js";
import { wsConnectionStatus } from "@/lib/api/realtime";

type Props = {
  /** Vault-id suffix, e.g. "…2F2C". */
  accountSuffix: string;
  /** Live note count. */
  noteCount: number;
  /** Number of items currently in trash. */
  trashCount?: number;
  onSettings?: () => void;
  onSignOut?: () => void;
  onTrash?: () => void;
};

/**
 * The instrument status line — pinned to the bottom edge of the explorer
 * drawer. Navigation sits above; a terminal-style encryption readout sits at
 * the very bottom edge, making the encryption posture visible (the quiet
 * sovereignty signature). Mono, tabular figures.
 *
 * Canonical phrasing: "end-to-end encrypted; the server holds only ciphertext."
 * The line shows the first clause; the sign-in cue states it in full. Claims
 * stay within what the encryption model supports (server holds ciphertext; the
 * key is on-device, memory-only).
 */
export function InstrumentStatusLine(props: Props) {
  const synced = createMemo(() => wsConnectionStatus() === "open");
  const connLabel = createMemo(() => {
    switch (wsConnectionStatus()) {
      case "open":
        return "synced";
      case "reconnecting":
        return "reconnecting";
      case "connecting":
        return "connecting";
      default:
        return "offline";
    }
  });

  return (
    <div class="mt-auto">
      {/* Navigation — above the readout. */}
      <nav class="flex gap-1 px-3 pt-2">
        <button
          type="button"
          class="flex-1 flex items-center gap-2 py-[7px] px-[10px] bg-transparent border-none text-fg-tertiary font-sans text-[12.5px] cursor-pointer transition-colors duration-fast ease-mondview hover:bg-[rgba(255,255,255,0.04)] hover:text-fg focus-ring"
          onClick={props.onSettings}
        >
          <span class="i-iconoir-settings icon-sm shrink-0" aria-hidden="true" />
          Settings
        </button>
        <button
          type="button"
          class="flex-1 flex items-center gap-2 py-[7px] px-[10px] bg-transparent border-none font-sans text-[12.5px] cursor-pointer transition-colors duration-fast ease-mondview hover:bg-[rgba(255,255,255,0.04)] hover:text-fg focus-ring"
          classList={{
            "text-fg-tertiary": (props.trashCount ?? 0) === 0,
            "text-fg": (props.trashCount ?? 0) > 0,
          }}
          onClick={props.onTrash}
          aria-label="Trash"
        >
          <span class="i-iconoir-trash icon-sm shrink-0" aria-hidden="true" />
          Trash
          <Show when={(props.trashCount ?? 0) > 0}>
            <span class="font-mono text-[10px] tabular-nums opacity-80">{props.trashCount}</span>
          </Show>
        </button>
        <button
          type="button"
          class="flex-1 flex items-center gap-2 py-[7px] px-[10px] bg-transparent border-none text-fg-tertiary font-sans text-[12.5px] cursor-pointer transition-colors duration-fast ease-mondview hover:bg-[rgba(255,255,255,0.04)] hover:text-fg focus-ring"
          onClick={props.onSignOut}
        >
          <span class="i-iconoir-log-out icon-sm shrink-0" aria-hidden="true" />
          Sign out
        </button>
      </nav>

      {/* Encryption readout — the bottom edge. */}
      <div class="border-t border-hairline-3 px-4 pt-[10px] pb-3 font-mono text-[11px] tabular-nums leading-relaxed">
        <div class="flex items-center gap-1.5 text-fg-secondary">
          <span class="i-iconoir-lock icon-xs shrink-0" aria-hidden="true" />
          <span>end-to-end encrypted</span>
        </div>
        <div class="flex items-center gap-1.5 text-fg-tertiary mt-1">
          <span
            class="w-[6px] h-[6px] rounded-full shrink-0"
            classList={{ "bg-fg-secondary": synced(), "bg-warning": !synced() }}
            aria-hidden="true"
          />
          <span>{connLabel()}</span>
          <span aria-hidden="true">·</span>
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
