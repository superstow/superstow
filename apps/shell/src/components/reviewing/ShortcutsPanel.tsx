import { createEffect, createMemo, For, onCleanup, Show } from "solid-js";
import { Modal, ModalBody, ModalHeader } from "@/components/primitives/Modal";
import { activeShortcuts, displayCombo, type ShortcutDef } from "@/lib/keyboard/registry";

const TITLE_ID = "shortcuts-panel-title";

type Props = {
  open: boolean;
  onClose: () => void;
  /** A mouse gesture the keys do not cover, said under them. */
  tip?: string;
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

  // The open dialog takes focus, and the registry stands aside inside a dialog,
  // so the key that opened the panel has to be answered here to close it.
  createEffect(() => {
    if (!props.open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "?" || event.repeat) return;
      // Only this panel's own dialog: `?` typed in one opened on top belongs to it.
      // Focus falls to body when the person clicks the panel's plain text; the
      // key is still ours then, as long as no other dialog is open.
      const target = event.target;
      if (target === document.body) {
        const open = document.querySelectorAll('[aria-modal="true"]');
        if (open.length !== 1 || open[0]?.getAttribute("aria-labelledby") !== TITLE_ID) return;
      } else if (
        !(target instanceof Element) ||
        !target.closest(`[aria-labelledby="${TITLE_ID}"]`)
      ) {
        return;
      }
      event.preventDefault();
      props.onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    onCleanup(() => document.removeEventListener("keydown", onKeyDown));
  });

  return (
    <Modal open={props.open} onClose={props.onClose} labelledBy={TITLE_ID}>
      <ModalHeader id={TITLE_ID}>Keyboard shortcuts</ModalHeader>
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
                <h3 class="eyebrow-label">{section.group}</h3>
                <ul class="flex flex-col gap-1 list-none pl-0">
                  <For each={section.defs}>
                    {(def) => (
                      <li class="flex items-center justify-between gap-4">
                        <span class="font-sans text-body text-fg">{def.description}</span>
                        <kbd class="font-mono text-caption text-fg-secondary px-2 py-0.5 border border-hairline-1 rounded-sm bg-surface-2 shadow-[inset_0_-1px_0_var(--hairline-2)]">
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
        <Show when={props.tip}>
          <p class="font-sans text-caption text-fg-secondary mt-3 mb-0">{props.tip}</p>
        </Show>
      </ModalBody>
    </Modal>
  );
}
