import { createSignal, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { UPDATE_PROMPT } from "@/lib/bridges/setup";
import { createCopy } from "@/lib/ui/copy";

/** Copies the prompt that has an agent move itself to this app's bridge, or
 *  shows it to copy by hand where the clipboard is refused. */
export function CopyUpdatePrompt() {
  const { copied, copy } = createCopy();
  const [refused, setRefused] = createSignal(false);
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => void copy(UPDATE_PROMPT).then((ok) => setRefused(!ok))}
      >
        {copied() ? "Copied" : "Copy update prompt"}
      </Button>
      <Show when={refused()}>
        <pre class="m-0 p-3 basis-full select-text font-mono text-[12px] leading-relaxed text-fg-secondary bg-surface-2 border border-hairline-3 whitespace-pre-wrap [overflow-wrap:anywhere]">
          {UPDATE_PROMPT}
        </pre>
      </Show>
    </>
  );
}
