import { Show } from "solid-js";
import { FrontmatterForm } from "@/components/notes/FrontmatterForm";
import { iconButton } from "@/components/primitives/icon-button";
import type { Frontmatter, NoteType } from "@/lib/api/types";

type Props = {
  /** Stable note id — shown as a faint caption (kept off the paper). */
  noteId?: string;
  type: NoteType;
  frontmatter: Frontmatter;
  onChange: (next: { type: NoteType; frontmatter: Frontmatter }) => void;
  /** Section count from the note structure; hidden when zero. */
  sectionCount?: number;
  /** Close the drawer (the rail's info toggle owns the open state too). */
  onClose: () => void;
};

/**
 * Right-hand details drawer. Keeps the note's metadata — typed frontmatter and
 * the section count — off the writing surface so the paper stays clean,
 * tucked behind an icon and revealed on demand.
 */
export function InfoPanel(props: Props) {
  return (
    <aside
      class="h-full overflow-y-auto w-[var(--info-width)] shrink-0 border-l border-hairline-2 bg-sidebar"
      aria-label="Note details"
      data-component="info-panel"
    >
      <div class="flex items-center justify-between gap-2 px-4 py-3 border-b border-hairline-2">
        <span class="eyebrow-label">Details</span>
        <button
          type="button"
          onClick={props.onClose}
          aria-label="Collapse details"
          title="Collapse details"
          class={iconButton({ size: "sm" })}
        >
          <span aria-hidden="true" class="i-lucide-panel-right-close icon-sm" />
        </button>
      </div>
      <div class="p-3 flex flex-col gap-3">
        <Show when={props.noteId}>
          <span class="font-mono text-[11px] text-fg-tertiary tracking-wide break-all">
            {props.noteId}
          </span>
        </Show>
        <Show when={(props.sectionCount ?? 0) > 0}>
          <span class="eyebrow-label" data-testid="section-count">
            § {props.sectionCount} sections
          </span>
        </Show>
        <FrontmatterForm
          type={props.type}
          frontmatter={props.frontmatter}
          onChange={props.onChange}
        />
      </div>
    </aside>
  );
}
