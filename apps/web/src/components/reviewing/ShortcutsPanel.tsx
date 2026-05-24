import { createMemo, For, Show } from "solid-js";
import { Modal, ModalBody, ModalHeader } from "@/components/primitives/Modal";
import { activeShortcuts, displayCombo, type ShortcutDef } from "@/lib/keyboard/registry";

type Props = {
  open: boolean;
  onClose: () => void;
};

/**
 * Modal renderer for the active scope's shortcuts. Groups by the
 * `group` field on each shortcut so the panel reads as sections
 * (e.g. "Navigation", "Actions") rather than one undifferentiated
 * list.
 */
export function ShortcutsPanel(props: Props) {
  const grouped = createMemo(() => {
    if (!props.open) return [];
    const shortcuts = activeShortcuts();
    const buckets = new Map<string, ShortcutDef[]>();
    for (const def of shortcuts) {
      const key = def.group ?? "Shortcuts";
      const existing = buckets.get(key) ?? [];
      existing.push(def);
      buckets.set(key, existing);
    }
    return Array.from(buckets.entries()).map(([group, defs]) => ({ group, defs }));
  });

  return (
    <Modal open={props.open} onClose={props.onClose} labelledBy="shortcuts-panel-title">
      <ModalHeader id="shortcuts-panel-title">Keyboard shortcuts</ModalHeader>
      <ModalBody>
        <Show
          when={grouped().length > 0}
          fallback={
            <p class="font-sans text-caption text-fg-tertiary">
              No shortcuts registered on this surface.
            </p>
          }
        >
          <For each={grouped()}>
            {(section) => (
              <div class="flex flex-col gap-2" data-testid="shortcuts-section">
                <h3 class="font-sans text-caption text-fg-tertiary uppercase tracking-wide">
                  {section.group}
                </h3>
                <ul class="flex flex-col gap-1 list-none pl-0">
                  <For each={section.defs}>
                    {(def) => (
                      <li class="flex items-center justify-between gap-4">
                        <span class="font-sans text-body text-fg">{def.description}</span>
                        <kbd class="font-mono text-caption text-fg-secondary px-1.5 py-0.5 border border-hairline-2 rounded-sm bg-surface-raised">
                          {displayCombo(def.keys)}
                        </kbd>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            )}
          </For>
        </Show>
      </ModalBody>
    </Modal>
  );
}
