/**
 * What one tab of this browser tells the others, so the vault is open or locked
 * in all of them at once rather than in the one where it happened:
 *
 * | A tab                        | Every other tab                                   |
 * |------------------------------|---------------------------------------------------|
 * | locks (Lock vault, Forget,   | saves what is open and locks, with the same reason |
 * | a new passphrase)            |                                                   |
 * | locks on idle                | looks again, and locks if no tab is in use        |
 * | signs out                    | saves what is open and signs out                  |
 * | unlocks                      | on the lock screen for that account, opens from   |
 * |                              | the key kept on this device, without asking       |
 * | moves the shared key (a      | stops offering an Undo that the new key would     |
 * | disconnect, a Re-secure)     | refuse                                            |
 *
 * Same origin only, which is the browser's rule for a BroadcastChannel. Nothing
 * secret is sent: an account id, which the lock screen shows in part anyway, and
 * the shared key's version number, never the key. A tab that misses a message
 * (a browser with no BroadcastChannel, a page frozen in the background) still
 * finds the kept key gone the next time it looks (`WebLockWatcher`), and is
 * told an Undo will not work when it is pressed.
 */

import type { LockReason } from "@/lib/auth/lock-reason";

export type TabSignal =
  | {
      readonly kind: "locked";
      readonly reason: LockReason;
      /** Only the tabs on this account lock. Absent: every tab. */
      readonly accountId?: string;
    }
  | { readonly kind: "signed-out" }
  | { readonly kind: "unlocked"; readonly accountId: string }
  | { readonly kind: "key-moved"; readonly accountId: string; readonly version: number };

const CHANNEL = "superstow-tabs";

const REASONS: ReadonlySet<string> = new Set<LockReason>([
  "locked",
  "idle",
  "forgot",
  "reload",
  "passphrase",
  "elsewhere",
  "account",
]);

/** A message read back, or null for one this app did not send. */
export function tabSignalOf(data: unknown): TabSignal | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as Record<string, unknown>;
  switch (d.kind) {
    case "locked":
      if (typeof d.reason !== "string" || !REASONS.has(d.reason)) return null;
      return {
        kind: "locked",
        reason: d.reason as LockReason,
        ...(typeof d.accountId === "string" ? { accountId: d.accountId } : {}),
      };
    case "signed-out":
      return { kind: "signed-out" };
    case "unlocked":
      return typeof d.accountId === "string" ? { kind: "unlocked", accountId: d.accountId } : null;
    case "key-moved":
      return typeof d.accountId === "string" &&
        typeof d.version === "number" &&
        Number.isSafeInteger(d.version) &&
        d.version > 0
        ? { kind: "key-moved", accountId: d.accountId, version: d.version }
        : null;
    default:
      return null;
  }
}

export interface TabChannel {
  /** Tell every other tab. Never to this one. */
  tell(signal: TabSignal): void;
  /** Hear the other tabs. Returns the way to stop. */
  hear(listener: (signal: TabSignal) => void): () => void;
  close(): void;
}

/** One tab's end of the channel, opened when first used. A browser with none
 *  tells and hears nothing. A test opens a second one to be another tab. */
export function createTabChannel(): TabChannel {
  let channel: BroadcastChannel | null | undefined;
  const listeners = new Set<(signal: TabSignal) => void>();

  function open(): BroadcastChannel | null {
    if (channel !== undefined) return channel;
    channel = null;
    if (typeof BroadcastChannel === "undefined") return channel;
    try {
      const opened = new BroadcastChannel(CHANNEL);
      // Node's keeps a test process alive; a browser's has no such method.
      (opened as { unref?: () => void }).unref?.();
      opened.onmessage = (e: MessageEvent) => {
        const signal = tabSignalOf(e.data);
        if (signal) for (const listener of [...listeners]) listener(signal);
      };
      channel = opened;
    } catch {
      // No channel: the other tabs find out when they next look.
    }
    return channel;
  }

  return {
    tell(signal) {
      try {
        open()?.postMessage(signal);
      } catch {
        // A closed channel: nothing to tell.
      }
    },
    hear(listener) {
      open();
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      channel?.close();
      channel = undefined;
      listeners.clear();
    },
  };
}

const thisTab = createTabChannel();

export const tellOtherTabs = (signal: TabSignal): void => thisTab.tell(signal);
export const hearOtherTabs = (listener: (signal: TabSignal) => void): (() => void) =>
  thisTab.hear(listener);
