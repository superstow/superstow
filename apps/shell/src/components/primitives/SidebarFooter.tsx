type SidebarFooterProps = {
  accountSuffix: string;
  onSettings?: () => void;
  onLockVault?: () => void;
  class?: string;
};

export function SidebarFooter(props: SidebarFooterProps) {
  return (
    <div class={`border-t border-hairline-3 pt-[10px] px-3 pb-3 ${props.class ?? ""}`}>
      <div class="flex items-center gap-2 py-[6px] px-2 rounded-sm font-mono text-[11px] text-fg-secondary">
        <span class="w-[6px] h-[6px] rounded-full bg-success shrink-0" aria-hidden="true" />
        <span>{props.accountSuffix}</span>
      </div>
      <div class="flex gap-1 mt-1">
        <button
          type="button"
          class="flex-1 flex items-center gap-2 py-[7px] px-[10px] rounded-sm bg-transparent border-none text-fg-secondary text-[12.5px] cursor-pointer transition-colors duration-fast ease-superstow hover:bg-[rgba(234,236,238,0.04)] hover:text-fg focus-ring"
          onClick={props.onSettings}
        >
          <span class="i-iconoir-settings icon-sm shrink-0" aria-hidden="true" />
          Settings
        </button>
        <button
          type="button"
          class="flex-1 flex items-center gap-2 py-[7px] px-[10px] rounded-sm bg-transparent border-none text-fg-secondary text-[12.5px] cursor-pointer transition-colors duration-fast ease-superstow hover:bg-ink-04 hover:text-fg focus-ring"
          onClick={props.onLockVault}
        >
          <span class="i-iconoir-lock-square icon-sm shrink-0" aria-hidden="true" />
          Lock vault
        </button>
      </div>
    </div>
  );
}
