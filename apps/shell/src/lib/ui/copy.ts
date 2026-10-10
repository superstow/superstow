import { createSignal, onCleanup } from "solid-js";

/**
 * Copy text to the clipboard, with a short-lived "copied" flag for the button
 * that did it. Best effort: a refused clipboard leaves the text on screen to
 * copy by hand, which every caller shows anyway.
 */
export function createCopy(resetMs = 1500) {
  const [copied, setCopied] = createSignal<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;
  onCleanup(() => {
    if (timer) clearTimeout(timer);
  });

  async function copy(text: string, key = text): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => setCopied(null), resetMs);
    } catch {
      // Left on screen for manual copy.
    }
  }

  return { copied, copy };
}
